// BALNEX global single-token lifecycle lock: the state machine. Pure logic, no storage and no network of its own.
// The server (server/lifecycleLock.js) feeds it the stored record and a `chain` object that reads Devnet; the tests feed it fakes.
//
//   UNLOCKED               no active launch (also the state after a reservation is released)
//   TOKEN_RESERVED         a launcher holds the lock and is creating a token          (expires after RESERVE_MS if nothing was created)
//   TOKEN_CREATED          the mint exists on-chain; no pool yet
//   POOL_PENDING           a pool-creation transaction was prepared/sent; outcome not verified
//   POOL_RUNNING           the pool is verified on-chain (a created token is NEVER treated as a running pool)
//   ADD_LIQUIDITY_PENDING  an add-liquidity transaction was sent; outcome not verified
//   REMOVAL_PENDING        a removal transaction was sent; outcome not verified
//   RECOVERY_REQUIRED      an operation was interrupted or could not be verified; the lock is KEPT until reconciled on-chain
//   RESOLVED               liquidity removal verified on-chain (or an empty token abandoned); the lock is free again
//
// Rules: a state only advances when `chain` independently verifies it; a pending transaction is never success; an error never
// means "not submitted" (undecidable outcomes keep or enter a locked state); nothing here releases the lock on a refresh,
// wallet change or timeout, except an EMPTY reservation (no token was ever created) which expires.
import { evidenceOf } from "./poolEvidence.js";
import { judgeDrainedPool } from "./drainedPool.js";

export const STATES = ["UNLOCKED", "TOKEN_RESERVED", "TOKEN_CREATED", "POOL_PENDING", "POOL_RUNNING", "ADD_LIQUIDITY_PENDING", "REMOVAL_PENDING", "RECOVERY_REQUIRED", "RESOLVED"];
export const RESERVE_MS = 10 * 60 * 1000;
export const PENDING_STATES = ["POOL_PENDING", "ADD_LIQUIDITY_PENDING", "REMOVAL_PENDING"];
export const FREE_STATES = ["UNLOCKED", "RESOLVED"];
// Every action that changes or reports lifecycle state needs a wallet-signed, single-use authorisation (checked by the server,
// which then sets req.proof; the machine refuses these actions without it). `reconcile` is the one exception: it takes NO
// caller-supplied evidence and can only apply what the chain proves about evidence that was already authorised and recorded.
export const SIGNED_ACTIONS = ["acquire", "release", "tokenCreated", "abandon", "poolPending", "poolRunning", "addPending", "removalPending", "removalVerified", "interrupted", "adoptExisting"];
// A pending record must carry the last block height its transaction can land in. A claim further ahead than a real blockhash
// can be (150 blocks of life, plus slack) is refused, so evidence can't be made to "never expire".
export const MAX_BLOCKS_AHEAD = 300;
const HISTORY_MAX = 40;

const PENDING_FOR = { pool: "POOL_PENDING", add: "ADD_LIQUIDITY_PENDING", removal: "REMOVAL_PENDING" };
const KIND_OF = { POOL_PENDING: "pool", ADD_LIQUIDITY_PENDING: "add", REMOVAL_PENDING: "removal" };

export const isLocked = (record, now = Date.now()) => {
  if (!record || FREE_STATES.includes(record.state)) return false;
  if (record.state === "TOKEN_RESERVED" && now > record.reservedUntil) return false;
  return true;
};

// Public view (what the API returns and the UI shows). Never contains keys or secrets, only public chain data.
export function publicView(record, now = Date.now()) {
  if (!record) return { state: "UNLOCKED", locked: false };
  return {
    state: record.state,
    locked: isLocked(record, now),
    version: record.version,
    wallet: record.wallet || null,
    mint: record.mint || null,
    poolId: record.poolId || null,
    lpMint: record.lpMint || null,
    signatures: record.signatures || {},
    pending: record.pending || null,
    recoveringFrom: record.recoveringFrom || null,
    reservedUntil: record.reservedUntil || null,
    adopted: Boolean(record.adopted),
    evidence: record.evidence || null,
    updatedAt: record.updatedAt || null,
    history: (record.history || []).slice(-10),
  };
}

const move = (record, to, action, now, patch = {}, note = "") => ({
  ...record,
  ...patch,
  state: to,
  version: (record.version || 0) + 1,
  updatedAt: now,
  history: [...(record.history || []), { at: now, from: record.state, to, action, ...(note ? { note } : {}) }].slice(-HISTORY_MAX),
});

const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });
const unavailable = (err) => ({ ok: false, reason: "chain_unavailable", detail: String(err?.message || err).slice(0, 160) });
const same = (a, b) => Boolean(a) && a === b;

// Runs `fn`; a thrown chain error is "can't tell", never a verdict.
async function safely(fn) {
  try {
    return { value: await fn() };
  } catch (err) {
    return { error: err };
  }
}

// What the chain says about a pending transaction: "confirmed" | "failed" | "expired" (never landed, can't land) | "unknown".
// With { final: true } (the unlock decision) a landed transaction only counts once it is FINALIZED; before that: "unfinalized".
// Expiry is judged on the FINALIZED block height, so no fork can still include a transaction declared expired.
async function judgeTransaction(chain, pending, { final = false } = {}) {
  const sig = pending?.signature;
  if (!sig) return { verdict: "unknown", why: "no signature recorded" };
  const landed = (check) => {
    if (final && check.state !== "finalized") return { verdict: "unfinalized" };
    return { verdict: "confirmed", touchesPool: check.touchesPool !== false };
  };
  const tx = await safely(() => chain.txCheck(sig, pending.poolId));
  if (tx.error) return { error: tx.error };
  if (tx.value.state === "confirmed" || tx.value.state === "finalized") return landed(tx.value);
  if (tx.value.state === "failed") return { verdict: "failed" };
  // Not found: only "expired" once the blockhash can no longer land AND a second look at the signature still finds nothing.
  if (Number.isFinite(pending.lastValidBlockHeight)) {
    const height = await safely(() => chain.blockHeight("finalized"));
    if (height.error) return { error: height.error };
    if (height.value > pending.lastValidBlockHeight) {
      const again = await safely(() => chain.txCheck(sig, pending.poolId));
      if (again.error) return { error: again.error };
      if (again.value.state === "notfound") return { verdict: "expired" };
      if (again.value.state === "failed") return { verdict: "failed" };
      return landed(again.value);
    }
  }
  return { verdict: "unknown" };
}

// Validates the block-height expiry that every pending record must carry. Returns an error result, or null when acceptable.
async function expiryProblem(req, chain) {
  const lvh = req.lastValidBlockHeight;
  if (!Number.isSafeInteger(lvh) || lvh <= 0) return refuse("bad_request", { why: "lastValidBlockHeight is required" });
  const height = await safely(() => chain.blockHeight("finalized"));
  if (height.error) return unavailable(height.error);
  if (lvh > height.value + MAX_BLOCKS_AHEAD) return refuse("block_height_implausible", { why: "lastValidBlockHeight is further ahead than a blockhash can live" });
  return null;
}

// A pool that exists, is this token's, and holds NO liquidity. A zero LP supply is NOT proof that liquidity was withdrawn (LP can be
// burned without withdrawing the assets), so this re-reads everything at FINALIZED commitment and demands the full evidence in
// src/lib/drainedPool.js. Returns null when the chain has no history reader (old behaviour: stay locked), otherwise
// { ok:true, evidence, signatures, note, pool } or { ok:false, why, detail }. It reads only; it never signs or sends anything.
async function verifyDrained(record, pending, chain, now) {
  if (typeof chain.poolHistory !== "function") return null;
  const unreadable = (err) => ({ ok: false, why: "evidence_unreadable", detail: String(err?.message || err).slice(0, 160) });
  const fin = await safely(() => chain.pool(pending.poolId, "finalized"));
  if (fin.error) return unreadable(fin.error);
  const f = fin.value;
  if (!f?.ok) return f?.reason === "unreadable" ? { ok: false, why: "evidence_unreadable", detail: f.detail || "" } : { ok: false, why: `pool_${f?.reason || "unverified"}`, detail: f?.detail || "" };
  if (!f.drained) return { ok: false, why: "not_drained_at_finalized", detail: `finalized LP supply is ${f.mintSupply}` };
  const lp = await safely(() => chain.lpBalanceRaw(record.wallet, f.lpMint, "finalized"));
  if (lp.error) return unreadable(lp.error);
  const history = await safely(() => chain.poolHistory(f, { creationSignature: pending.signature }));
  if (history.error) return unreadable(history.error);
  const verdict = judgeDrainedPool({ record, pending, pool: f, lpBalance: lp.value, history: history.value, now });
  return { ...verdict, pool: f };
}

// Resolves a PENDING / RECOVERY_REQUIRED record against the chain. Returns { record, result }.
async function settle(record, chain, now, action) {
  const kind = record.state === "RECOVERY_REQUIRED" ? KIND_OF[record.recoveringFrom] : KIND_OF[record.state];
  const pending = record.pending;
  if (!kind || !pending) return { record, result: refuse("nothing_to_reconcile", { state: record.state }) };
  const from = record.state === "RECOVERY_REQUIRED" ? record.recoveringFrom : record.state;
  const stay = (reason, extra) => {
    if (record.state === "RECOVERY_REQUIRED") return { record, result: refuse(reason, { state: record.state, ...extra }) };
    return { record, result: refuse(reason, { state: record.state, ...extra }) };
  };
  const toRecovery = (reason, extra = {}) => {
    const next = record.state === "RECOVERY_REQUIRED" ? record : move(record, "RECOVERY_REQUIRED", action, now, { recoveringFrom: from }, extra.why ? `${reason}: ${extra.why}` : reason);
    return { record: next, result: refuse(reason, { state: next.state, ...extra }) };
  };

  if (kind === "pool") {
    const pool = await safely(() => chain.pool(pending.poolId));
    if (pool.error) return stay("chain_unavailable", { detail: String(pool.error.message || pool.error).slice(0, 160) });
    const f = pool.value;
    if (f?.ok) {
      // The pool exists and passed the full on-chain check. It must be THIS token's pool and hold liquidity.
      if (f.mint !== record.mint) return toRecovery("pool_token_mismatch");
      if (f.hasLiquidity) {
        return { record: move(record, "POOL_RUNNING", action, now, { poolId: pending.poolId, lpMint: f.lpMint, pending: null, recoveringFrom: null, evidence: evidenceOf(f), signatures: { ...record.signatures, pool: pending.signature || null } }, "pool verified on-chain"), result: { ok: true, state: "POOL_RUNNING" } };
      }
      // Drained: the pool is NEVER moved to POOL_RUNNING. It resolves only with complete, independently verified withdrawal evidence;
      // anything missing, ambiguous, unreadable or inconsistent keeps the lock in RECOVERY_REQUIRED.
      const drained = await verifyDrained(record, pending, chain, now);
      if (!drained) return toRecovery("pool_has_no_liquidity");
      if (!drained.ok) return toRecovery("pool_has_no_liquidity", { why: drained.why, detail: drained.detail });
      const evidence = { ...evidenceOf(drained.pool), verification: drained.evidence };
      return { record: move(record, "RESOLVED", action, now, { poolId: pending.poolId, lpMint: drained.pool.lpMint, pending: null, recoveringFrom: null, evidence, signatures: { ...record.signatures, ...drained.signatures }, resolvedAt: now, resolution: "drained_pool_verified" }, drained.note), result: { ok: true, state: "RESOLVED", resolution: "drained_pool_verified", signatures: drained.signatures } };
    }
    if (f?.reason === "unreadable") return stay("chain_unavailable", { detail: f.detail });
    if (f && !["not_found"].includes(f.reason)) return toRecovery(`pool_${f.reason}`); // something is there but it isn't a valid pool for this token
    const tx = await judgeTransaction(chain, pending);
    if (tx.error) return stay("chain_unavailable", { detail: String(tx.error.message || tx.error).slice(0, 160) });
    if (tx.verdict === "failed" || tx.verdict === "expired") {
      // Definitely not created: the token still exists and the launch may continue to a NEW pool attempt.
      return { record: move(record, "TOKEN_CREATED", action, now, { pending: null, recoveringFrom: null }, `pool transaction ${tx.verdict}`), result: { ok: true, state: "TOKEN_CREATED", reverted: tx.verdict } };
    }
    return toRecovery("pool_unverified");
  }

  if (kind === "add") {
    const tx = await judgeTransaction(chain, pending);
    if (tx.error) return stay("chain_unavailable", { detail: String(tx.error.message || tx.error).slice(0, 160) });
    if (tx.verdict === "unknown") return toRecovery("add_liquidity_unverified");
    // Either way the pool (and its liquidity) is still there; the lock stays held in POOL_RUNNING.
    return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null }, `add liquidity ${tx.verdict}`), result: { ok: true, state: "POOL_RUNNING", outcome: tx.verdict } };
  }

  // removal
  const tx = await judgeTransaction(chain, pending, { final: true });
  if (tx.error) return stay("chain_unavailable", { detail: String(tx.error.message || tx.error).slice(0, 160) });
  if (tx.verdict === "failed" || tx.verdict === "expired") {
    return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null }, `removal ${tx.verdict}`), result: refuse("removal_not_landed", { state: "POOL_RUNNING", outcome: tx.verdict }) };
  }
  if (tx.verdict === "unknown") return toRecovery("removal_unverified");
  if (tx.verdict === "unfinalized") return stay("awaiting_finalization"); // landed but not final yet: nothing changes, ask again shortly
  // Landed and FINALIZED. The unlock needs ALL of: the transaction touched the pool, the pool passes the full on-chain check for THIS
  // token, the remover's balance of the (chain-derived) LP mint is zero, and the LP mint's whole supply is zero (every holder, not
  // just this wallet, has withdrawn). Anything unreadable or inconsistent keeps the lock.
  if (!tx.touchesPool) return toRecovery("removal_transaction_unrelated_to_pool");
  const pool = await safely(() => chain.pool(record.poolId, "finalized"));
  if (pool.error || !pool.value?.ok) return toRecovery("removal_pool_unverified");
  const f = pool.value;
  if (f.mint !== record.mint) return toRecovery("pool_token_mismatch");
  const lp = await safely(() => chain.lpBalanceRaw(pending.wallet || record.wallet, f.lpMint, "finalized"));
  if (lp.error) return toRecovery("removal_balance_unreadable");
  let raw;
  try {
    raw = BigInt(lp.value);
  } catch {
    return toRecovery("removal_balance_unreadable");
  }
  const sigs = { ...record.signatures, removal: pending.signature };
  if (raw !== 0n) {
    // A confirmed PARTIAL removal: this wallet still holds LP, so liquidity remains and the lock stays.
    return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null, lpMint: f.lpMint, evidence: evidenceOf(f), signatures: sigs }, "partial removal confirmed; this wallet still holds LP"), result: refuse("liquidity_remains", { state: "POOL_RUNNING" }) };
  }
  if (!f.drained) {
    return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null, lpMint: f.lpMint, evidence: evidenceOf(f), signatures: sigs }, `this wallet holds no LP but the pool still has ${f.mintSupply} LP supply held by others`), result: refuse("liquidity_remains_in_pool", { state: "POOL_RUNNING", lpMintSupply: String(f.mintSupply) }) };
  }
  return { record: move(record, "RESOLVED", action, now, { pending: null, recoveringFrom: null, lpMint: f.lpMint, evidence: evidenceOf(f), signatures: sigs, resolvedAt: now }, "removal verified: the pool's LP supply is zero"), result: { ok: true, state: "RESOLVED" } };
}

// Applies one request to the stored record. Returns { record, result, changed }. `record` is the NEW record to store
// (or the old one unchanged). Never throws for chain trouble.
export async function transition(record, req, chain, now = Date.now()) {
  const act = req?.action;
  const owner = record?.wallet;
  const mine = (r) => !r.wallet || !owner || r.wallet === owner;
  const done = (r, result) => ({ record: r, result, changed: r !== record });

  if (act === "status") return done(record, { ok: true, state: record?.state || "UNLOCKED", view: publicView(record, now) });

  // Defence in depth: the server only sets `proof` after verifying a single-use wallet signature for exactly this action.
  if (SIGNED_ACTIONS.includes(act) && req.proof !== true) return done(record, refuse("not_authorised"));

  // ---- acquire ----
  if (act === "acquire") {
    if (!req.wallet || !req.reservationId) return done(record, refuse("bad_request"));
    if (record && record.state === "TOKEN_RESERVED" && record.reservationId === req.reservationId && now <= record.reservedUntil) {
      return done(record, { ok: true, state: record.state, alreadyHeld: true }); // duplicate request
    }
    if (record && isLocked(record, now)) {
      return done(record, refuse("locked", { state: record.state, holder: record.wallet || null, mint: record.mint || null, view: publicView(record, now) }));
    }
    const base = record ? { previous: { mint: record.mint || null, poolId: record.poolId || null, state: record.state, at: record.updatedAt || null } } : {};
    const fresh = move(
      { ...base, version: record?.version || 0, history: record?.history || [], signatures: {} },
      "TOKEN_RESERVED",
      "acquire",
      now,
      { wallet: req.wallet, reservationId: req.reservationId, reservedUntil: now + RESERVE_MS, mint: null, poolId: null, lpMint: null, pending: null, recoveringFrom: null, createdAt: now }
    );
    fresh.history = [...(record?.history || []), { at: now, from: record?.state || "UNLOCKED", to: "TOKEN_RESERVED", action: "acquire" }].slice(-HISTORY_MAX);
    return done(fresh, { ok: true, state: "TOKEN_RESERVED" });
  }

  // ---- release an EMPTY reservation (token creation failed before anything could land) ----
  if (act === "release") {
    if (!record || record.state !== "TOKEN_RESERVED" || !same(record.reservationId, req.reservationId)) return done(record, refuse("not_reservation_holder", { state: record?.state || "UNLOCKED" }));
    return done(move(record, "UNLOCKED", "release", now, { reservationId: null }, "reservation released before any token existed"), { ok: true, state: "UNLOCKED" });
  }

  // ---- token created: the server verifies the mint on-chain ----
  if (act === "tokenCreated") {
    if (!req.wallet || !req.mint) return done(record, refuse("bad_request"));
    if (record?.state === "TOKEN_CREATED" && record.mint === req.mint) return done(record, { ok: true, state: "TOKEN_CREATED", alreadyApplied: true });
    const heldByThis = record && record.state === "TOKEN_RESERVED" && record.wallet === req.wallet;
    const free = !record || !isLocked(record, now);
    if (!heldByThis && !free) return done(record, refuse("lock_lost", { state: record.state, holder: record.wallet || null }));
    const mint = await safely(() => chain.mintExists(req.mint));
    if (mint.error) return done(record, unavailable(mint.error));
    if (!mint.value) return done(record, refuse("mint_not_found", { state: record?.state || "UNLOCKED" }));
    const base = record && heldByThis ? record : { version: record?.version || 0, history: record?.history || [], signatures: {}, createdAt: now, previous: record ? { mint: record.mint || null, state: record.state } : undefined };
    return done(move(base, "TOKEN_CREATED", "tokenCreated", now, { wallet: req.wallet, mint: req.mint, reservationId: null, reservedUntil: null, signatures: { ...base.signatures, token: req.signature || null } }, heldByThis ? "mint verified" : "mint verified; adopted into the lock"), { ok: true, state: "TOKEN_CREATED" });
  }

  // ---- register an EXISTING pool (created before the lock existed) ----
  // `req.proof` is set ONLY by the server after it verified a single-use wallet signature; parseRequest strips it from clients.
  // Everything recorded comes from the chain: nothing is taken from the request except the wallet and pool address.
  if (act === "adoptExisting") {
    if (req.proof !== true || !req.wallet || !req.poolId) return done(record, refuse("not_authorised"));
    if (record && isLocked(record, now)) return done(record, refuse("locked", { state: record.state, holder: record.wallet || null, mint: record.mint || null }));
    const pool = await safely(() => chain.pool(req.poolId, "finalized"));
    if (pool.error) return done(record, unavailable(pool.error));
    const f = pool.value;
    if (!f?.ok) return done(record, f?.reason === "unreadable" ? unavailable(f.detail) : refuse("pool_not_verified", { why: f?.reason, detail: f?.detail }));
    if (f.creator !== req.wallet) return done(record, refuse("not_pool_creator"));
    const mint = await safely(() => chain.mintExists(f.mint));
    if (mint.error) return done(record, unavailable(mint.error));
    if (!mint.value) return done(record, refuse("mint_not_found"));
    if (!f.hasLiquidity) return done(record, refuse("pool_has_no_liquidity", { evidence: evidenceOf(f) })); // nothing to protect: nothing is written
    const base = { version: record?.version || 0, history: record?.history || [], signatures: {}, createdAt: now, previous: record ? { mint: record.mint || null, state: record.state } : undefined };
    return done(move(base, "POOL_RUNNING", "adoptExisting", now, { wallet: req.wallet, mint: f.mint, poolId: req.poolId, lpMint: f.lpMint, evidence: evidenceOf(f), adopted: true, pending: null, recoveringFrom: null }, "existing pool registered; verified on-chain"), { ok: true, state: "POOL_RUNNING", evidence: evidenceOf(f) });
  }

  if (!record || FREE_STATES.includes(record.state) || record.state === "TOKEN_RESERVED") {
    // Anything past token creation needs an existing launch.
    if (act === "interrupted" || act === "reconcile") return done(record, refuse("nothing_to_reconcile", { state: record?.state || "UNLOCKED" }));
    return done(record, refuse("no_active_launch", { state: record?.state || "UNLOCKED" }));
  }

  // ---- user abandons a token that never got a pool attempt ----
  if (act === "abandon") {
    if (record.state !== "TOKEN_CREATED" || !same(record.mint, req.mint) || !mine(req)) return done(record, refuse("cannot_abandon", { state: record.state }));
    return done(move(record, "RESOLVED", "abandon", now, { resolvedAt: now, abandoned: true }, "abandoned before any pool attempt"), { ok: true, state: "RESOLVED" });
  }

  if (act === "interrupted") {
    if (!PENDING_STATES.includes(record.state)) return done(record, refuse("not_pending", { state: record.state }));
    return done(move(record, "RECOVERY_REQUIRED", "interrupted", now, { recoveringFrom: record.state }, "operation interrupted"), { ok: true, state: "RECOVERY_REQUIRED" });
  }

  // ---- record that a transaction is about to be / was sent (a pending state; never success) ----
  if (act === "poolPending" || act === "addPending" || act === "removalPending") {
    const kind = act === "poolPending" ? "pool" : act === "addPending" ? "add" : "removal";
    const target = PENDING_FOR[kind];
    const needFrom = kind === "pool" ? "TOKEN_CREATED" : "POOL_RUNNING";
    if (record.wallet !== req.wallet || !same(record.mint, req.mint) || !req.signature) return done(record, refuse("bad_request", { state: record.state }));
    if (record.state === target && record.pending?.signature === req.signature) return done(record, { ok: true, state: target, alreadyApplied: true });
    if (record.state !== needFrom) return done(record, refuse("illegal_transition", { state: record.state, wanted: target }));
    if (kind === "pool" && !req.poolId) return done(record, refuse("bad_request", { why: "poolId is required" }));
    const problem = await expiryProblem(req, chain);
    if (problem) return done(record, problem);
    const pending = { kind, signature: req.signature, poolId: kind === "pool" ? req.poolId : record.poolId || null, lpMint: record.lpMint || null, wallet: req.wallet, lastValidBlockHeight: req.lastValidBlockHeight, at: now };
    // The LP mint is NEVER taken from a request: it is stored only after it is derived and verified from the pool account.
    return done(move(record, target, act, now, { pending, ...(kind === "pool" && pending.poolId ? { poolId: pending.poolId } : {}) }), { ok: true, state: target });
  }

  // ---- pool verified (also the path for a pool found on reload) ----
  if (act === "poolRunning") {
    if (record.state === "POOL_RUNNING" && record.poolId === req.poolId) return done(record, { ok: true, state: "POOL_RUNNING", alreadyApplied: true });
    if (!["TOKEN_CREATED", "POOL_PENDING", "RECOVERY_REQUIRED"].includes(record.state) || record.wallet !== req.wallet || !same(record.mint, req.mint) || !req.poolId) return done(record, refuse("illegal_transition", { state: record.state, wanted: "POOL_RUNNING" }));
    if (record.state === "RECOVERY_REQUIRED" && record.recoveringFrom !== "POOL_PENDING") return done(record, refuse("illegal_transition", { state: record.state }));
    const pool = await safely(() => chain.pool(req.poolId));
    if (pool.error) return done(record, unavailable(pool.error));
    const f = pool.value;
    if (!f?.ok) return done(record, f?.reason === "unreadable" ? unavailable(f.detail) : refuse("pool_not_verified", { state: record.state, why: f?.reason }));
    if (f.mint !== record.mint) return done(record, refuse("pool_token_mismatch", { state: record.state }));
    if (!f.hasLiquidity) return done(record, refuse("pool_has_no_liquidity", { state: record.state }));
    return done(move(record, "POOL_RUNNING", "poolRunning", now, { poolId: req.poolId, lpMint: f.lpMint, evidence: evidenceOf(f), pending: null, recoveringFrom: null, signatures: { ...record.signatures, ...(record.pending?.signature ? { pool: record.pending.signature } : {}) } }, "pool verified on-chain"), { ok: true, state: "POOL_RUNNING" });
  }

  // ---- removal verified: the only way to RESOLVED with liquidity ----
  if (act === "removalVerified") {
    if (record.state === "POOL_RUNNING") {
      if (record.wallet !== req.wallet || !same(record.mint, req.mint) || !req.signature) return done(record, refuse("bad_request", { state: record.state }));
      const problem = await expiryProblem(req, chain);
      if (problem) return done(record, problem);
      const staged = move(record, "REMOVAL_PENDING", "removalVerified", now, { pending: { kind: "removal", signature: req.signature, poolId: record.poolId, lpMint: record.lpMint || null, wallet: req.wallet, lastValidBlockHeight: req.lastValidBlockHeight, at: now } });
      const out = await settle(staged, chain, now, "removalVerified");
      // A refusal that left the staged (pending/recovery) record in place is kept so the evidence is not lost.
      return done(out.record, out.result);
    }
    if (record.state === "RESOLVED") return done(record, { ok: true, state: "RESOLVED", alreadyApplied: true });
    if (!(record.state === "REMOVAL_PENDING" || (record.state === "RECOVERY_REQUIRED" && record.recoveringFrom === "REMOVAL_PENDING"))) return done(record, refuse("illegal_transition", { state: record.state, wanted: "RESOLVED" }));
    const out = await settle(record, chain, now, "removalVerified");
    return done(out.record, out.result);
  }

  if (act === "reconcile") {
    if (!(PENDING_STATES.includes(record.state) || record.state === "RECOVERY_REQUIRED")) return done(record, refuse("nothing_to_reconcile", { state: record.state }));
    const out = await settle(record, chain, now, "reconcile");
    return done(out.record, out.result);
  }

  return done(record, refuse("unknown_action"));
}
