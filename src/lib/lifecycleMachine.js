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
export const STATES = ["UNLOCKED", "TOKEN_RESERVED", "TOKEN_CREATED", "POOL_PENDING", "POOL_RUNNING", "ADD_LIQUIDITY_PENDING", "REMOVAL_PENDING", "RECOVERY_REQUIRED", "RESOLVED"];
export const RESERVE_MS = 10 * 60 * 1000;
export const PENDING_STATES = ["POOL_PENDING", "ADD_LIQUIDITY_PENDING", "REMOVAL_PENDING"];
export const FREE_STATES = ["UNLOCKED", "RESOLVED"];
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
async function judgeTransaction(chain, pending) {
  const sig = pending?.signature;
  if (!sig) return { verdict: "unknown", why: "no signature recorded" };
  const tx = await safely(() => chain.txCheck(sig, pending.poolId));
  if (tx.error) return { error: tx.error };
  if (tx.value.state === "confirmed") return { verdict: "confirmed", touchesPool: tx.value.touchesPool !== false };
  if (tx.value.state === "failed") return { verdict: "failed" };
  // Not found: only "expired" once the blockhash can no longer land AND a second look at the signature still finds nothing.
  if (Number.isFinite(pending.lastValidBlockHeight)) {
    const height = await safely(() => chain.blockHeight());
    if (height.error) return { error: height.error };
    if (height.value > pending.lastValidBlockHeight) {
      const again = await safely(() => chain.txCheck(sig, pending.poolId));
      if (again.error) return { error: again.error };
      if (again.value.state === "notfound") return { verdict: "expired" };
      return { verdict: again.value.state === "confirmed" ? "confirmed" : "failed", touchesPool: again.value.touchesPool !== false };
    }
  }
  return { verdict: "unknown" };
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
  const toRecovery = (reason) => {
    const next = record.state === "RECOVERY_REQUIRED" ? record : move(record, "RECOVERY_REQUIRED", action, now, { recoveringFrom: from }, reason);
    return { record: next, result: refuse(reason, { state: next.state }) };
  };

  if (kind === "pool") {
    const pool = await safely(() => chain.poolInfo(pending.poolId, record.mint));
    if (pool.error) return stay("chain_unavailable", { detail: String(pool.error.message || pool.error).slice(0, 160) });
    if (pool.value.exists && pool.value.ownedByCpmm && pool.value.referencesMint) {
      return { record: move(record, "POOL_RUNNING", action, now, { poolId: pending.poolId, pending: null, recoveringFrom: null, signatures: { ...record.signatures, pool: pending.signature || null } }, "pool verified on-chain"), result: { ok: true, state: "POOL_RUNNING" } };
    }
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
  const tx = await judgeTransaction(chain, pending);
  if (tx.error) return stay("chain_unavailable", { detail: String(tx.error.message || tx.error).slice(0, 160) });
  if (tx.verdict === "failed" || tx.verdict === "expired") {
    return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null }, `removal ${tx.verdict}`), result: refuse("removal_not_landed", { state: "POOL_RUNNING", outcome: tx.verdict }) };
  }
  if (tx.verdict === "unknown") return toRecovery("removal_unverified");
  // Confirmed. The unlock needs the transaction to touch the pool AND the remover's LP balance to be read back as zero.
  if (!tx.touchesPool) return toRecovery("removal_transaction_unrelated_to_pool");
  const lp = await safely(() => chain.lpBalanceRaw(pending.wallet || record.wallet, pending.lpMint || record.lpMint));
  if (lp.error) return toRecovery("removal_balance_unreadable");
  let raw;
  try {
    raw = BigInt(lp.value);
  } catch {
    return toRecovery("removal_balance_unreadable");
  }
  if (raw === 0n) {
    return { record: move(record, "RESOLVED", action, now, { pending: null, recoveringFrom: null, signatures: { ...record.signatures, removal: pending.signature }, resolvedAt: now }, "removal verified: LP balance is zero"), result: { ok: true, state: "RESOLVED" } };
  }
  // A confirmed PARTIAL removal: liquidity remains, so the lock stays.
  return { record: move(record, "POOL_RUNNING", action, now, { pending: null, recoveringFrom: null, signatures: { ...record.signatures, removal: pending.signature } }, "partial removal confirmed; LP remains"), result: refuse("liquidity_remains", { state: "POOL_RUNNING" }) };
}

// Applies one request to the stored record. Returns { record, result, changed }. `record` is the NEW record to store
// (or the old one unchanged). Never throws for chain trouble.
export async function transition(record, req, chain, now = Date.now()) {
  const act = req?.action;
  const owner = record?.wallet;
  const mine = (r) => !r.wallet || !owner || r.wallet === owner;
  const done = (r, result) => ({ record: r, result, changed: r !== record });

  if (act === "status") return done(record, { ok: true, state: record?.state || "UNLOCKED", view: publicView(record, now) });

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
    const pending = { kind, signature: req.signature, poolId: req.poolId || record.poolId || null, lpMint: req.lpMint || record.lpMint || null, wallet: req.wallet, lastValidBlockHeight: Number.isFinite(req.lastValidBlockHeight) ? req.lastValidBlockHeight : null, at: now };
    return done(move(record, target, act, now, { pending, ...(pending.poolId ? { poolId: pending.poolId } : {}), ...(pending.lpMint ? { lpMint: pending.lpMint } : {}) }), { ok: true, state: target });
  }

  // ---- pool verified (also the path for a pool found on reload) ----
  if (act === "poolRunning") {
    if (record.state === "POOL_RUNNING" && record.poolId === req.poolId) return done(record, { ok: true, state: "POOL_RUNNING", alreadyApplied: true });
    if (!["TOKEN_CREATED", "POOL_PENDING", "RECOVERY_REQUIRED"].includes(record.state) || record.wallet !== req.wallet || !same(record.mint, req.mint) || !req.poolId) return done(record, refuse("illegal_transition", { state: record.state, wanted: "POOL_RUNNING" }));
    if (record.state === "RECOVERY_REQUIRED" && record.recoveringFrom !== "POOL_PENDING") return done(record, refuse("illegal_transition", { state: record.state }));
    const pool = await safely(() => chain.poolInfo(req.poolId, record.mint));
    if (pool.error) return done(record, unavailable(pool.error));
    if (!(pool.value.exists && pool.value.ownedByCpmm && pool.value.referencesMint)) return done(record, refuse("pool_not_verified", { state: record.state }));
    return done(move(record, "POOL_RUNNING", "poolRunning", now, { poolId: req.poolId, lpMint: req.lpMint || record.lpMint || null, pending: null, recoveringFrom: null, signatures: { ...record.signatures, ...(record.pending?.signature ? { pool: record.pending.signature } : {}) } }, "pool verified on-chain"), { ok: true, state: "POOL_RUNNING" });
  }

  // ---- removal verified: the only way to RESOLVED with liquidity ----
  if (act === "removalVerified") {
    if (record.state === "POOL_RUNNING") {
      if (record.wallet !== req.wallet || !same(record.mint, req.mint) || !req.signature) return done(record, refuse("bad_request", { state: record.state }));
      const staged = move(record, "REMOVAL_PENDING", "removalVerified", now, { pending: { kind: "removal", signature: req.signature, poolId: record.poolId, lpMint: req.lpMint || record.lpMint, wallet: req.wallet, lastValidBlockHeight: Number.isFinite(req.lastValidBlockHeight) ? req.lastValidBlockHeight : null, at: now } });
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
