// MOCKED (in-memory Redis stand-in with the same atomic semantics, fake Devnet, real Ed25519 signatures made with Node's crypto in place
// of Phantom's signMessage; no network, no transaction). Wallet-signed authorisation of every lifecycle-changing action, rate limiting,
// the inspect cache, finalized-only unlocks and recovery from expired pending records, all against the real state machine.
import crypto from "node:crypto";
import { makeRunner, loadSrc } from "./load.mjs";
import { BINDINGS, CHALLENGE_TTL_MS, LIMITS, bucketOf, createHandler, createMemoryStore, parseRequest, rateLimit, route, scopeOf, visitorOf } from "../server/lifecycleLock.js";
import { MAX_BLOCKS_AHEAD, RESERVE_MS, SIGNED_ACTIONS, transition } from "../src/lib/lifecycleMachine.js";
import { encodeBase58 } from "../src/lib/poolEvidence.js";
const t = makeRunner();
const id = (c, n = 44) => c.repeat(n).slice(0, n).replace(/[0OIl]/g, "9");
const MINT = id("M"), MINT2 = id("N"), POOL = id("P"), POOL2 = id("Q"), LP = id("L");
const SIG_POOL = id("p", 88), SIG_ADD = id("a", 88), SIG_REM = id("r", 88), SIG_TOK = id("t", 88);
const mkWallet = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519"); return { address: encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")), sign: (text) => crypto.sign(null, Buffer.from(text), privateKey).toString("base64") }; };
const A = mkWallet(), B = mkWallet();
const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: A.address, solReserve: 5n, tokenReserve: 9n, mintSupply: 1000n, stateLpSupply: 1100n, lockedLp: 100n, hasLiquidity: true, drained: false, ...o });
const drained = () => facts({ mintSupply: 0n, stateLpSupply: 100n, hasLiquidity: false, drained: true });

function world() {
  const w = { now: 9_000_000, pool: facts(), mints: new Set([MINT]), lp: new Map(), txs: new Map(), heights: { confirmed: 100, finalized: 100 }, reads: { pool: [], lp: [], height: [], poolCalls: 0 }, down: false };
  w.store = createMemoryStore({ now: () => w.now });
  w.chain = {
    pool: async (_p, c = "confirmed") => { w.reads.poolCalls += 1; w.reads.pool.push(c); if (w.down) throw new Error("rpc down"); return w.pool; },
    mintExists: async (m) => w.mints.has(m),
    txCheck: async (s) => w.txs.get(s) || { state: "notfound" },
    blockHeight: async (c = "confirmed") => { w.reads.height.push(c); if (w.down) throw new Error("rpc down"); return w.heights[c]; },
    lpBalanceRaw: async (wal, mint, c = "confirmed") => { w.reads.lp.push(c); return String(w.lp.get(`${wal}:${mint}`) ?? "0"); },
  };
  w.raw = (req) => route({ store: w.store, chain: w.chain, req: { cluster: "devnet", ...req }, now: () => w.now });
  w.record = () => { const v = w.store.map.get("balnex:global-lifecycle-lock:v1:devnet"); return v ? JSON.parse(v) : null; };
  w.state = () => w.record()?.state || "UNLOCKED";
  // the full, correct signed flow for one action
  w.signed = async (signer, req) => { const c = await w.raw({ ...req, action: "challenge", forAction: req.action }); if (!c.ok) return c; return w.raw({ ...req, nonce: c.nonce, proofSignature: signer.sign(c.message) }); };
  return w;
}
const RES = "res-auth-0001";
async function upTo(w, stage) {
  await w.signed(A, { action: "acquire", wallet: A.address, reservationId: RES });
  if (stage === "reserved") return;
  await w.signed(A, { action: "tokenCreated", wallet: A.address, mint: MINT, signature: SIG_TOK });
  if (stage === "token") return;
  await w.signed(A, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  if (stage === "poolPending") return;
  w.txs.set(SIG_POOL, { state: "finalized" });
  await w.signed(A, { action: "poolRunning", wallet: A.address, mint: MINT, poolId: POOL });
}

// ---- 1. every lifecycle-changing action needs a signature; the machine refuses even if the server forgot ----
{ const w = world();
  const calls = {
    acquire: { wallet: A.address, reservationId: RES }, release: { wallet: A.address, reservationId: RES }, tokenCreated: { wallet: A.address, mint: MINT },
    abandon: { wallet: A.address, mint: MINT }, poolPending: { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 },
    poolRunning: { wallet: A.address, mint: MINT, poolId: POOL }, addPending: { wallet: A.address, mint: MINT, signature: SIG_ADD, lastValidBlockHeight: 150 },
    removalPending: { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 }, removalVerified: { wallet: A.address, mint: MINT, signature: SIG_REM },
    interrupted: { wallet: A.address, mint: MINT }, adoptExisting: { wallet: A.address, poolId: POOL },
  };
  t.ok("the signed set is exactly the lifecycle-changing actions (everything except reconcile / status / inspect / challenge)", SIGNED_ACTIONS.length === 11 && !SIGNED_ACTIONS.includes("reconcile") && Object.keys(BINDINGS).length === 11 && SIGNED_ACTIONS.every((a) => BINDINGS[a]));
  let allRefused = true, machineRefused = true;
  for (const [action, f] of Object.entries(calls)) {
    const r = await w.raw({ action, ...f });
    allRefused &&= r.ok === false && r.reason === "challenge_invalid";
    const m = await transition(null, { action, cluster: "devnet", ...f }, w.chain, w.now);
    machineRefused &&= m.result.reason === "not_authorised" && m.changed === false;
  }
  t.ok("every signed action without a nonce/signature is refused by the server", allRefused);
  t.ok("...and by the state machine itself when the proof flag is missing (defence in depth)", machineRefused);
  t.ok("nothing was written by any refused request", w.record() === null);
  const p = parseRequest({ cluster: "devnet", action: "acquire", wallet: A.address, reservationId: RES, proof: true });
  t.ok("a client-supplied proof flag is stripped at parse", p.proof === undefined);
  const viaFlag = await w.raw({ action: "acquire", wallet: A.address, reservationId: RES, proof: true });
  t.ok("sending proof:true with no signature authorises nothing", viaFlag.reason === "challenge_invalid" && w.record() === null); }

// ---- 2. the complete lifecycle, every step signed ----
{ const w = world();
  const r1 = await w.signed(A, { action: "acquire", wallet: A.address, reservationId: RES });
  const r2 = await w.signed(A, { action: "tokenCreated", wallet: A.address, mint: MINT, signature: SIG_TOK });
  const r3 = await w.signed(A, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  w.txs.set(SIG_POOL, { state: "finalized" });
  const r4 = await w.signed(A, { action: "poolRunning", wallet: A.address, mint: MINT, poolId: POOL });
  const r5 = await w.signed(A, { action: "addPending", wallet: A.address, mint: MINT, signature: SIG_ADD, lastValidBlockHeight: 160 });
  w.txs.set(SIG_ADD, { state: "confirmed" }); const r5b = await w.raw({ action: "reconcile" });
  const r6 = await w.signed(A, { action: "removalPending", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 170 });
  t.ok("signed: acquire -> token -> pool pending -> pool running -> add pending -> (reconcile) -> removal pending", [r1, r2, r3, r4, r5, r5b, r6].every((r) => r.ok) && w.state() === "REMOVAL_PENDING");
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = drained();
  const r7 = await w.signed(A, { action: "removalVerified", wallet: A.address, mint: MINT, signature: SIG_REM });
  t.ok("signed removalVerified with a finalized removal and a drained pool -> RESOLVED", r7.ok && w.state() === "RESOLVED");
  const r8 = await w.signed(B, { action: "acquire", wallet: B.address, reservationId: "res-auth-0002" }); t.ok("the lock is then free for the next signed acquire", r8.ok && w.state() === "TOKEN_RESERVED"); }
{ const w = world(); await upTo(w, "reserved");
  t.ok("signed release by the reservation holder frees it", (await w.signed(A, { action: "release", wallet: A.address, reservationId: RES })).state === "UNLOCKED"); }
{ const w = world(); await upTo(w, "token");
  t.ok("signed abandon of a token with no pool attempt", (await w.signed(A, { action: "abandon", wallet: A.address, mint: MINT })).state === "RESOLVED"); }
{ const w = world(); await upTo(w, "poolPending");
  t.ok("signed interrupted -> RECOVERY_REQUIRED (still locked)", (await w.signed(A, { action: "interrupted", wallet: A.address, mint: MINT })).state === "RECOVERY_REQUIRED" && w.state() === "RECOVERY_REQUIRED"); }

// ---- 3. bindings: a signature covers exactly one request ----
async function misuse(label, fromReq, toReq, signer = A, stage = "token") {
  const w = world(); await upTo(w, stage);
  const c = await w.raw({ ...fromReq, action: "challenge", forAction: fromReq.action });
  const before = JSON.stringify(w.record());
  const r = await w.raw({ ...toReq, nonce: c.nonce, proofSignature: signer.sign(c.message) });
  t.ok(label, r.ok === false && JSON.stringify(w.record()) === before, JSON.stringify(r));
}
await misuse("a signature for 'abandon' can't authorise 'poolPending' (different action)", { action: "abandon", wallet: A.address, mint: MINT }, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
await misuse("a signature for one pool can't authorise another", { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL2, signature: SIG_POOL, lastValidBlockHeight: 150 });
await misuse("a signature for one transaction signature can't authorise another", { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_ADD, lastValidBlockHeight: 150 });
await misuse("a signature can't be reused with a different expiry height", { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 399 });
await misuse("a signature for one mint can't authorise another (abandon)", { action: "abandon", wallet: A.address, mint: MINT2 }, { action: "abandon", wallet: A.address, mint: MINT });
await misuse("a signature for one reservation can't release another", { action: "release", wallet: A.address, reservationId: "res-other-9999" }, { action: "release", wallet: A.address, reservationId: RES }, A, "reserved");
await misuse("a challenge issued for wallet A can't be signed by wallet B", { action: "abandon", wallet: A.address, mint: MINT }, { action: "abandon", wallet: A.address, mint: MINT }, B);
await misuse("a challenge issued for A can't be used as B's request", { action: "abandon", wallet: A.address, mint: MINT }, { action: "abandon", wallet: B.address, mint: MINT }, B);
{ const w = world(); await upTo(w, "token"); const c = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const r = await w.raw({ action: "abandon", wallet: A.address, mint: MINT, nonce: c.nonce, proofSignature: A.sign(c.message + " ") });
  t.ok("a signature over altered text is refused", r.reason === "bad_signature" && w.state() === "TOKEN_CREATED"); }
{ const w = world(); const r = await w.raw({ action: "challenge", forAction: "poolPending", wallet: A.address, mint: MINT });
  t.ok("a challenge is not issued when a bound field is missing (e.g. no expiry height)", r.ok === false && r.reason === "bad_request" && w.store.map.size === 0);
  const s = scopeOf("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM }); t.ok("optional bindings are explicit ('none') so they can't be swapped later", s.lastValidBlockHeight === "none"); }
{ const w = world(); await upTo(w, "token"); const c = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  t.ok("the signed text names the action, cluster, wallet, resource, nonce and expiry and says it is not a transaction", /authorise abandon/.test(c.message) && /Cluster: devnet/.test(c.message) && c.message.includes(A.address) && c.message.includes(`mint: ${MINT}`) && c.message.includes(`Nonce: ${c.nonce}`) && /Expires: \d+/.test(c.message) && /sends no transaction/.test(c.message)); }

// ---- 4. replay, expiry, supersession, concurrency ----
{ const w = world(); await upTo(w, "token"); const c = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const req = { action: "abandon", wallet: A.address, mint: MINT, nonce: c.nonce, proofSignature: A.sign(c.message) };
  const first = await w.raw(req); t.ok("a signed request is accepted once", first.ok && w.state() === "RESOLVED");
  await w.signed(B, { action: "acquire", wallet: B.address, reservationId: "res-auth-0003" }); await w.signed(B, { action: "tokenCreated", wallet: B.address, mint: MINT2 }).catch(() => {});
  const replay = await w.raw(req); t.ok("replaying the exact same signed request is refused (nonce is single use)", replay.reason === "challenge_invalid"); }
{ const w = world(); await upTo(w, "poolPending"); w.txs.set(SIG_POOL, { state: "notfound" });
  const c = await w.raw({ action: "challenge", forAction: "interrupted", wallet: A.address, mint: MINT }); w.now += CHALLENGE_TTL_MS + 1;
  const r = await w.raw({ action: "interrupted", wallet: A.address, mint: MINT, nonce: c.nonce, proofSignature: A.sign(c.message) });
  t.ok("an expired challenge is refused and changes nothing", r.reason === "challenge_invalid" && w.state() === "POOL_PENDING"); }
{ const w = world(); await upTo(w, "poolPending"); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = drained(); w.lp.set(`${A.address}:${LP}`, 0);
  const c = await w.raw({ action: "challenge", forAction: "removalVerified", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 }); w.now += CHALLENGE_TTL_MS + 5000;
  const r = await w.raw({ action: "removalVerified", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150, nonce: c.nonce, proofSignature: A.sign(c.message) });
  t.ok("an expired or invalid request can NEVER unlock the lifecycle", !r.ok && w.state() !== "RESOLVED" && (await w.raw({ action: "status" })).view.locked); }
{ const w = world(); await upTo(w, "token");
  const c1 = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const c2 = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const old = await w.raw({ action: "abandon", wallet: A.address, mint: MINT, nonce: c1.nonce, proofSignature: A.sign(c1.message) });
  t.ok("only ONE challenge is outstanding per wallet and resource: a newer one supersedes the older", old.reason === "challenge_invalid" && w.state() === "TOKEN_CREATED");
  t.ok("...and the newest one works", (await w.raw({ action: "abandon", wallet: A.address, mint: MINT, nonce: c2.nonce, proofSignature: A.sign(c2.message) })).ok); }
{ const w = world(); await upTo(w, "token");
  const a = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const other = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT2 });
  const bw = await w.raw({ action: "challenge", forAction: "abandon", wallet: B.address, mint: MINT });
  t.ok("challenges for a different resource or a different wallet don't supersede each other", (await w.raw({ action: "abandon", wallet: A.address, mint: MINT, nonce: a.nonce, proofSignature: A.sign(a.message) })).ok && other.ok && bw.ok); }
{ const w = world(); await upTo(w, "token"); const c = await w.raw({ action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT });
  const req = { action: "abandon", wallet: A.address, mint: MINT, nonce: c.nonce, proofSignature: A.sign(c.message) };
  const results = await Promise.all(Array.from({ length: 10 }, () => w.raw(req)));
  t.ok("10 simultaneous uses of one signed request: exactly one is accepted", results.filter((r) => r.ok).length === 1 && w.state() === "RESOLVED"); }
{ const w = world(); const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => w.signed(i % 2 ? A : B, { action: "acquire", wallet: (i % 2 ? A : B).address, reservationId: `res-race-${i}000` })));
  t.ok("8 simultaneous signed acquires from two wallets: exactly one wins the lock", rs.filter((r) => r.ok).length === 1 && w.state() === "TOKEN_RESERVED"); }
{ const w = world(); await upTo(w, "token");
  const r = await w.signed(B, { action: "poolPending", wallet: B.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  t.ok("a validly signed request from the WRONG wallet (not the launch's wallet) changes nothing", !r.ok && w.state() === "TOKEN_CREATED");
  const r2 = await w.signed(B, { action: "abandon", wallet: B.address, mint: MINT }); t.ok("...including abandon", !r2.ok && w.state() === "TOKEN_CREATED"); }

// ---- 5. mandatory block-height expiry and recovery from expired pending records ----
{ const w = world(); await upTo(w, "token");
  const noLvh = await w.raw({ action: "challenge", forAction: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL });
  t.ok("a pending record can't even be authorised without an expiry height", noLvh.reason === "bad_request");
  const far = await w.signed(A, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 100 + MAX_BLOCKS_AHEAD + 1 });
  t.ok("an expiry height further ahead than a blockhash can live is refused", far.reason === "block_height_implausible" && w.state() === "TOKEN_CREATED");
  w.down = true; const unreadable = await w.signed(A, { action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  t.ok("the chain height unreadable -> refused (fail closed), nothing recorded", unreadable.reason === "chain_unavailable" && w.state() === "TOKEN_CREATED"); }
for (const [label, stage, post] of [["pool", "poolPending", "TOKEN_CREATED"]]) {
  const w = world(); await upTo(w, stage); w.pool = { ok: false, reason: "not_found" };
  t.ok(`${label} pending, blockhash still valid -> stays pending (it may yet land)`, (await w.raw({ action: "reconcile" })).reason === "pool_unverified" || ["POOL_PENDING", "RECOVERY_REQUIRED"].includes(w.state()));
  w.heights.confirmed = 999; const stillOpen = await w.raw({ action: "reconcile" });
  t.ok("expiry is judged on the FINALIZED height only (a high confirmed height is not enough)", !stillOpen.ok && w.state() !== post);
  w.heights.finalized = 151; const out = await w.raw({ action: "reconcile" });
  t.ok(`${label} pending past its expiry on the finalized chain and never seen -> recovered to ${post}`, out.ok && w.state() === post && w.reads.height.includes("finalized")); }
{ const w = world(); await upTo(w, "poolPending"); w.pool = { ok: false, reason: "not_found" }; w.heights.finalized = 151; w.txs.set(SIG_POOL, { state: "confirmed" });
  const r = await w.raw({ action: "reconcile" }); t.ok("expired height but the transaction DID land -> never reverted", w.state() !== "TOKEN_CREATED"); void r; }
{ const w = world(); await upTo(w, "poolPending"); w.pool = { ok: false, reason: "not_found" }; w.heights.finalized = 151; w.down = false;
  const orig = w.chain.txCheck; let n = 0; w.chain.txCheck = async (s) => (++n === 1 ? { state: "notfound" } : { state: "confirmed" });
  await w.raw({ action: "reconcile" }); t.ok("a transaction that appears on the second look is not declared expired", w.state() !== "TOKEN_CREATED"); w.chain.txCheck = orig; }
{ const w = world(); await upTo(w, "poolRunning"); await w.signed(A, { action: "removalPending", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 });
  t.ok("(removal pending recorded)", w.state() === "REMOVAL_PENDING");
  await w.signed(A, { action: "interrupted", wallet: A.address, mint: MINT }); w.heights.finalized = 151;
  const r = await w.raw({ action: "reconcile" });
  t.ok("an interrupted removal that expired without landing returns to POOL_RUNNING (still locked, nothing withdrawn)", w.state() === "POOL_RUNNING" && !r.ok && (await w.raw({ action: "status" })).view.locked); }
{ const w = world(); await upTo(w, "poolRunning"); await w.signed(A, { action: "addPending", wallet: A.address, mint: MINT, signature: SIG_ADD, lastValidBlockHeight: 150 }); w.heights.finalized = 151;
  t.ok("an add-liquidity record that expired returns to POOL_RUNNING", (await w.raw({ action: "reconcile" })).state === "POOL_RUNNING"); }
{ const w = world(); const r = await w.raw({ action: "reconcile" }); t.ok("unsigned reconcile can't create or advance anything with no recorded pending evidence", r.reason === "nothing_to_reconcile" && w.record() === null);
  await upTo(w, "token"); t.ok("...nor after a token exists", (await w.raw({ action: "reconcile" })).reason === "nothing_to_reconcile" && w.state() === "TOKEN_CREATED"); }

// ---- 6. finalized-only adoption and RESOLVED ----
{ const w = world(); const r = await w.signed(A, { action: "adoptExisting", wallet: A.address, poolId: POOL });
  t.ok("adoption reads the pool at FINALIZED commitment", r.ok && w.reads.pool.every((c) => c === "finalized") && w.reads.pool.length >= 1); }
{ const w = world(); await upTo(w, "poolRunning"); await w.signed(A, { action: "removalPending", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 });
  w.txs.set(SIG_REM, { state: "confirmed", touchesPool: true }); w.pool = drained(); w.lp.set(`${A.address}:${LP}`, 0);
  const r = await w.raw({ action: "reconcile" });
  t.ok("a removal that is only CONFIRMED (not finalized) does not resolve; the state is unchanged", !r.ok && r.reason === "awaiting_finalization" && w.state() === "REMOVAL_PENDING");
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.reads.pool.length = 0; w.reads.lp.length = 0;
  const done = await w.raw({ action: "reconcile" });
  t.ok("once finalized, with a drained pool, it resolves; the pool and LP reads were at finalized", done.ok && w.state() === "RESOLVED" && w.reads.pool.every((c) => c === "finalized") && w.reads.lp.every((c) => c === "finalized")); }

// ---- 7. rate limiting (Redis-backed) ----
{ const w = world(); const lim = { ...LIMITS, challenge: { limit: 3, windowSec: 600, global: 5 } };
  const v1 = "v1", v2 = "v2"; const run = (v) => rateLimit({ store: w.store, bucket: "challenge", visitor: v, now: () => w.now, limits: lim });
  const rs = []; for (let i = 0; i < 4; i += 1) rs.push(await run(v1));
  t.ok("per-visitor limit: the 4th request in the window is refused with a Retry-After", rs.slice(0, 3).every((r) => r.ok) && !rs[3].ok && rs[3].retryAfterSec >= 1 && rs[3].retryAfterSec <= 600);
  t.ok("another visitor is unaffected", (await run(v2)).ok);
  t.ok("the global cap holds across visitors", (await run("v3")).ok === true && (await run("v4")).ok === false);
  w.now += 601 * 1000; t.ok("the window resets", (await run(v1)).ok);
  const par = await Promise.all(Array.from({ length: 20 }, () => rateLimit({ store: createMemoryStore({ now: () => w.now }), bucket: "challenge", visitor: "x", now: () => w.now, limits: lim })));
  t.ok("(independent stores don't share counts)", par.every((r) => r.ok));
  const shared = createMemoryStore({ now: () => w.now }); const burst = await Promise.all(Array.from({ length: 20 }, () => rateLimit({ store: shared, bucket: "challenge", visitor: "x", now: () => w.now, limits: lim })));
  t.ok("concurrent burst on a shared store: exactly the limit gets through", burst.filter((r) => r.ok).length === 3); }
{ t.ok("buckets: challenge / inspect / reconcile / read / write", bucketOf("challenge") === "challenge" && bucketOf("inspectPool") === "inspect" && bucketOf("reconcile") === "reconcile" && bucketOf("status") === "read" && SIGNED_ACTIONS.every((a) => bucketOf(a) === "write"));
  t.ok("the visitor key is a hash, never the address", visitorOf({ "x-vercel-forwarded-for": "203.0.113.9" }).length === 24 && !visitorOf({ "x-vercel-forwarded-for": "203.0.113.9" }).includes("203")); }
{ const w = world(); const limits = { ...LIMITS, inspect: { limit: 2, windowSec: 300, global: 100 }, challenge: { limit: 2, windowSec: 600, global: 100 } };
  const handler = createHandler({ store: w.store, chain: w.chain, now: () => w.now, limits, logger: { error() {} } });
  const call = async (body, headers = {}) => { const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } }; await handler({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json", "x-vercel-forwarded-for": "198.51.100.1", ...headers }, body }, res); return { status: res.status, body: JSON.parse(res.text), headers: res.headers }; };
  const ins = (pool) => call({ cluster: "devnet", action: "inspectPool", poolId: pool });
  const a = await ins(POOL), b = await ins(POOL2), c = await ins(id("R"));
  t.ok("handler: the 3rd inspectPool from one visitor gets 429 with Retry-After", a.status === 200 && b.status === 200 && c.status === 429 && Number(c.headers["Retry-After"]) >= 1 && c.body.error.code === "rate_limited");
  t.ok("handler: the limit is enforced BEFORE any chain read", w.reads.poolCalls === 2);
  const other = await call({ cluster: "devnet", action: "inspectPool", poolId: POOL }, { "x-vercel-forwarded-for": "198.51.100.77" }); t.ok("handler: a different visitor still gets through", other.status === 200);
  const ch = (n) => call({ cluster: "devnet", action: "challenge", forAction: "abandon", wallet: A.address, mint: MINT, ...(n ? {} : {}) });
  const c1 = await ch(), c2 = await ch(), c3 = await ch(); t.ok("handler: challenge issuance is limited too", c1.status === 200 && c2.status === 200 && c3.status === 429); }
{ const store = createMemoryStore(); store.incr = async () => { throw new Error("redis down"); }; const logs = [];
  const handler = createHandler({ store, chain: {}, logger: { error: (...a) => logs.push(a.join(" ")) } });
  const res = { headers: {}, setHeader() {}, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } };
  await handler({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json" }, body: { cluster: "devnet", action: "status" } }, res);
  t.ok("a failing rate-limit store fails CLOSED (503), nothing is processed", res.status === 503 && !/redis down/.test(logs.join(" "))); }

// ---- 8. inspectPool cache never authorises anything ----
{ const w = world(); const i1 = await w.raw({ action: "inspectPool", poolId: POOL, cluster: "devnet" });
  const i2 = await w.raw({ action: "inspectPool", poolId: POOL });
  t.ok("inspectPool is cached for a short time (one chain read)", i1.cached === false && i2.cached === true && w.reads.poolCalls === 1 && /Informational only/.test(i2.note));
  w.pool = drained(); const stale = await w.raw({ action: "inspectPool", poolId: POOL });
  t.ok("a stale (cached) inspection still says it has liquidity", stale.cached === true && stale.hasLiquidity === true);
  const adopt = await w.signed(A, { action: "adoptExisting", wallet: A.address, poolId: POOL });
  t.ok("...but adoption re-reads the chain and REFUSES: the stale cache can't authorise it", !adopt.ok && adopt.reason === "pool_has_no_liquidity" && w.record() === null);
  w.now += 16_000; const fresh = await w.raw({ action: "inspectPool", poolId: POOL }); t.ok("the cache expires after ~15 s", fresh.cached === false && fresh.drained === true); }
{ const w = world(); await upTo(w, "poolRunning"); await w.signed(A, { action: "removalPending", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 });
  await w.raw({ action: "inspectPool", poolId: POOL }); w.pool = drained(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${A.address}:${LP}`, 0);
  const r = await w.raw({ action: "reconcile" }); t.ok("resolution uses a live finalized read, not the inspect cache (cache said 'liquidity' but the pool was drained -> resolved correctly)", r.ok && w.state() === "RESOLVED");
  const w2 = world(); await upTo(w2, "poolRunning"); await w2.signed(A, { action: "removalPending", wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 });
  w2.pool = drained(); await w2.raw({ action: "inspectPool", poolId: POOL }); w2.pool = facts(); w2.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w2.lp.set(`${A.address}:${LP}`, 0);
  const r2 = await w2.raw({ action: "reconcile" }); t.ok("...and a cached 'drained' answer can't unlock a pool that has liquidity", !r2.ok && w2.state() !== "RESOLVED"); }
{ const w = world(); w.pool = { ok: false, reason: "unreadable", detail: "x" }; await w.raw({ action: "inspectPool", poolId: POOL }); w.pool = facts(); const again = await w.raw({ action: "inspectPool", poolId: POOL });
  t.ok("an unreadable result is never cached", again.cached === false && again.ok === true); }

// ---- 9. the real client flow, end to end against the real handler ----
{ const w = world(); const handler = createHandler({ store: w.store, chain: w.chain, now: () => w.now, logger: { error() {} } });
  const fetchImpl = async (url, init) => { const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } };
    await handler({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json" }, body: JSON.parse(init.body) }, res);
    return { ok: res.status < 400, status: res.status, json: async () => JSON.parse(res.text) }; };
  const C = await loadSrc("lib/lifecycleClient.js");
  const signMessage = async (bytes) => Uint8Array.from(Buffer.from(A.sign(Buffer.from(bytes).toString("utf8")), "base64"));
  const r = await C.signedLockRequest("acquire", { wallet: A.address, signMessage, reservationId: "res-client-0001" }, { fetchImpl });
  t.ok("client: challenge -> signMessage -> request works against the real server", r.ok && w.state() === "TOKEN_RESERVED" && w.record().wallet === A.address);
  const declined = await C.signedLockRequest("release", { wallet: A.address, signMessage: async () => { throw new Error("User rejected"); }, reservationId: "res-client-0001" }, { fetchImpl });
  t.ok("client: a declined signature sends nothing and changes nothing", declined.ok === false && declined.reason === "signature_declined" && w.state() === "TOKEN_RESERVED");
  const wrongKey = await C.signedLockRequest("release", { wallet: A.address, signMessage: async (b) => Uint8Array.from(Buffer.from(B.sign(Buffer.from(b).toString("utf8")), "base64")), reservationId: "res-client-0001" }, { fetchImpl });
  t.ok("client: a signature from the wrong key is refused by the server", wrongKey.ok === false && wrongKey.reason === "bad_signature" && w.state() === "TOKEN_RESERVED");
  const noSigner = await C.signedLockRequest("release", { wallet: A.address, reservationId: "res-client-0001" }, { fetchImpl });
  t.ok("client: a wallet that can't sign messages fails closed", noSigner.ok === false && noSigner.reason === "wallet_cannot_sign");
  const down = await C.signedLockRequest("release", { wallet: A.address, signMessage, reservationId: "res-client-0001" }, { fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  t.ok("client: network failure fails closed", down.ok === false && down.reason === "unavailable");
  const rel = await C.signedLockRequest("release", { wallet: A.address, signMessage, reservationId: "res-client-0001" }, { fetchImpl }); t.ok("client: the correct signed release succeeds", rel.ok && w.state() === "UNLOCKED"); }

// reservation expiry is unchanged by signing
{ const w = world(); await w.signed(A, { action: "acquire", wallet: A.address, reservationId: RES }); w.now += RESERVE_MS + 1;
  t.ok("an expired EMPTY reservation can still be taken by another signed acquire", (await w.signed(B, { action: "acquire", wallet: B.address, reservationId: "res-auth-0009" })).ok); }
process.exit(t.done("lockAuth (MOCKED)") ? 1 : 0);
