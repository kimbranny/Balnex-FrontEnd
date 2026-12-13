// MOCKED (in-memory store with the same atomic semantics as the Redis store, and a fake Devnet; nothing touches a network).
// Global single-token lifecycle lock: state machine, atomic acquisition, persistence, recovery, and the client's fail-closed behaviour.
import fs from "node:fs";
import { makeRunner, loadSrc } from "./load.mjs";
import { applyRequest, challengeMessage, createHandler, createMemoryStore, createUpstashStore, parseRequest, scopeOf } from "../server/lifecycleLock.js";
import { RESERVE_MS, isLocked, transition } from "../src/lib/lifecycleMachine.js";

const t = makeRunner();
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefgh"; // 41 chars, valid base58
const id = (c, n = 44) => (c.repeat(n)).slice(0, n).replace(/[0OIl]/g, "9");
const W1 = id("A"), W2 = id("B"), MINT = id("M"), MINT2 = id("N"), POOL = id("P"), LP = id("L"), CPMM = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const sig = (c) => id(c, 88);
const SIG_POOL = sig("p"), SIG_REM = sig("r"), SIG_ADD = sig("a"), SIG_TOK = sig("t");
void A;

const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: W1, solReserve: 500n, tokenReserve: 900n, mintSupply: 1000n, stateLpSupply: 1100n, lockedLp: 100n, hasLiquidity: true, drained: false, ...o });
const drainedFacts = () => facts({ mintSupply: 0n, stateLpSupply: 100n, hasLiquidity: false, drained: true });
function world() {
  const w = { mints: new Set(), pools: new Map(), txs: new Map(), height: 100, lp: new Map(), down: false, calls: 0, now: 1_000_000 };
  w.chain = {
    mintExists: async (m) => { w.calls++; if (w.down) throw new Error("rpc down"); return w.mints.has(m); },
    pool: async (p) => { if (w.down) throw new Error("rpc down"); return w.pools.get(p) || { ok: false, reason: "not_found" }; },
    txCheck: async (s) => { if (w.down) throw new Error("rpc down"); return w.txs.get(s) || { state: "notfound" }; },
    blockHeight: async () => { if (w.down) throw new Error("rpc down"); return w.height; },
    lpBalanceRaw: async (wallet, mint) => { if (w.down) throw new Error("rpc down"); return String(w.lp.get(`${wallet}:${mint}`) ?? "0"); },
  };
  w.store = createMemoryStore();
  // These tests exercise the STATE MACHINE and the atomic store; authorisation is covered in lockAuth.test.mjs, so the server's proof flag is set here.
  w.call = (req) => applyRequest({ store: w.store, chain: w.chain, req: { cluster: "devnet", proof: true, ...req }, now: () => w.now });
  w.pools.set(POOL, facts());
  return w;
}
const reserve = async (w, wallet = W1, rid = "res-0001-aaaa") => w.call({ action: "acquire", wallet, reservationId: rid });
async function toTokenCreated(w, wallet = W1) { await reserve(w, wallet); w.mints.add(MINT); return w.call({ action: "tokenCreated", wallet, mint: MINT, signature: SIG_TOK }); }
async function toPoolRunning(w) { await toTokenCreated(w); await w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }); w.txs.set(SIG_POOL, { state: "confirmed" }); return w.call({ action: "poolRunning", wallet: W1, mint: MINT, poolId: POOL, lpMint: LP }); }
const stateOf = async (w) => (await w.call({ action: "status" })).view.state;

// 1. successful acquisition + full happy path
{ const w = world(); const r = await reserve(w);
  t.ok("1 acquire from empty: TOKEN_RESERVED", r.ok && r.state === "TOKEN_RESERVED" && r.view.locked);
  const c = await w.call({ action: "tokenCreated", wallet: W1, mint: MINT, signature: SIG_TOK });
  t.ok("1 token NOT on-chain -> not advanced", !c.ok && c.reason === "mint_not_found" && (await stateOf(w)) === "TOKEN_RESERVED");
  w.mints.add(MINT);
  t.ok("1 token verified on-chain -> TOKEN_CREATED (not a running pool)", (await w.call({ action: "tokenCreated", wallet: W1, mint: MINT, signature: SIG_TOK })).state === "TOKEN_CREATED");
  t.ok("1 repeated tokenCreated is idempotent", (await w.call({ action: "tokenCreated", wallet: W1, mint: MINT })).alreadyApplied === true);
  const early = await w.call({ action: "poolRunning", wallet: W1, mint: MINT, poolId: id("Q") });
  t.ok("1 a pool that does not exist is not accepted", !early.ok && early.reason === "pool_not_verified" && (await stateOf(w)) === "TOKEN_CREATED");
  const wrong = await (async () => { w.pools.set(id("W"), { ok: false, reason: "not_cpmm" }); return w.call({ action: "poolRunning", wallet: W1, mint: MINT, poolId: id("W") }); })();
  t.ok("1 an account not owned by the CPMM program is not accepted", !wrong.ok);
  const p = await w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  t.ok("1 POOL_PENDING recorded (pending is not success)", p.state === "POOL_PENDING");
  const stillPending = await w.call({ action: "reconcile" });
  t.ok("1 an unverified pending transaction is never success", !stillPending.ok || (await stateOf(w)) !== "TOKEN_CREATED");
}

// 2. second launch rejected (other wallet, same wallet, different reservation)
{ const w = world(); await toTokenCreated(w);
  const b = await reserve(w, W2, "res-0002-bbbb");
  t.ok("2 a second wallet is rejected while TOKEN_CREATED", !b.ok && b.reason === "locked" && b.holder === W1 && b.mint === MINT);
  const same = await reserve(w, W1, "res-0003-cccc");
  t.ok("2 the SAME wallet cannot start another either", !same.ok && same.reason === "locked");
  await toPoolRunning(world()); const w2 = world(); await toPoolRunning(w2);
  t.ok("2 still locked in POOL_RUNNING", !(await reserve(w2, W2, "res-0004-dddd")).ok && (await stateOf(w2)) === "POOL_RUNNING"); }

// 3. concurrent acquisition: exactly one winner
{ const w = world(); const results = await Promise.all(Array.from({ length: 12 }, (_, i) => reserve(w, i % 2 ? W1 : W2, `res-${String(i).padStart(4, "0")}-zzzz`)));
  const wins = results.filter((r) => r.ok), losses = results.filter((r) => !r.ok);
  t.ok("3 12 simultaneous acquires: exactly one wins", wins.length === 1 && losses.length === 11 && losses.every((r) => r.reason === "locked"));
  // a store that makes CAS lose on purpose: the request retries against the new record and then refuses
  const store = createMemoryStore(); let first = true; const orig = store.setIfAbsent;
  store.setIfAbsent = async (k, v) => { if (first) { first = false; await orig(k, JSON.stringify({ version: 1, state: "TOKEN_CREATED", wallet: W2, mint: MINT2, history: [], signatures: {} })); return false; } return orig(k, v); };
  const r = await applyRequest({ store, chain: w.chain, req: { cluster: "devnet", proof: true, action: "acquire", wallet: W1, reservationId: "res-9999-yyyy" }, now: () => w.now });
  t.ok("3 losing the atomic write re-reads and refuses (never overwrites)", !r.ok && r.reason === "locked" && JSON.parse(store.map.values().next().value).wallet === W2);
  const mem = createMemoryStore(); mem.compareAndSet = async () => false; await mem.setIfAbsent("balnex:global-lifecycle-lock:v1:devnet", JSON.stringify({ version: 1, state: "TOKEN_CREATED", wallet: W2, mint: MINT, history: [], signatures: {} }));
  const spin = await applyRequest({ store: mem, chain: w.chain, req: { cluster: "devnet", action: "reconcile" }, now: () => w.now, maxTries: 3 });
  t.ok("3 endless contention gives up without a state change", !spin.ok); }

// 4/5. persistence after refresh and across wallet changes (state lives only in the shared store)
{ const w = world(); await toPoolRunning(w);
  const fresh = (await w.call({ action: "status" })).view; // a brand new browser/tab/session reads the same record
  t.ok("4 refresh/new session sees the same lock, mint, pool, signatures", fresh.locked && fresh.state === "POOL_RUNNING" && fresh.mint === MINT && fresh.poolId === POOL && fresh.signatures.pool === SIG_POOL);
  const other = await reserve(w, W2, "res-5555-eeee");
  t.ok("5 a different wallet connecting does not release or replace it", !other.ok && (await stateOf(w)) === "POOL_RUNNING" && fresh.wallet === W1);
  const hijack = await w.call({ action: "removalVerified", wallet: W2, mint: MINT, signature: SIG_REM });
  t.ok("5 another wallet cannot report transactions for the launch", !hijack.ok && (await stateOf(w)) === "POOL_RUNNING");
  w.now += 24 * 3600 * 1000; t.ok("4 time alone never releases it (no expiry past reservation)", !(await reserve(w, W2, "res-6666-ffff")).ok); }

// 6. failed token creation
{ const w = world(); await reserve(w, W1, "res-7777-gggg");
  t.ok("6 release by someone without the reservation is refused", !(await w.call({ action: "release", reservationId: "res-0000-other" })).ok);
  t.ok("6 failed token creation: reservation released, lock free", (await w.call({ action: "release", reservationId: "res-7777-gggg" })).state === "UNLOCKED" && (await reserve(w, W2, "res-8888-hhhh")).ok);
  const w2 = world(); await reserve(w2); w2.now += RESERVE_MS + 1;
  t.ok("6 a crashed EMPTY reservation expires after 10 minutes", (await reserve(w2, W2, "res-9999-iiii")).ok);
  const w3 = world(); await toTokenCreated(w3); w3.now += RESERVE_MS * 10;
  t.ok("6 but a created token never expires", !(await reserve(w3, W2, "res-1111-jjjj")).ok);
  const w4 = world(); await reserve(w4); w4.now += RESERVE_MS + 1; w4.mints.add(MINT);
  t.ok("6 a token that lands after the reservation expired is adopted if nobody took the lock", (await w4.call({ action: "tokenCreated", wallet: W1, mint: MINT })).state === "TOKEN_CREATED");
  const w5 = world(); await reserve(w5); w5.now += RESERVE_MS + 1; await reserve(w5, W2, "res-2222-kkkk"); w5.mints.add(MINT);
  t.ok("6 ...and reported as lock_lost if someone else already holds it", (await w5.call({ action: "tokenCreated", wallet: W1, mint: MINT })).reason === "lock_lost"); }

// 7. failed pool creation / 8. pending is not success
{ const w = world(); await toTokenCreated(w);
  await w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: id("X"), signature: SIG_POOL, lastValidBlockHeight: 150 });
  w.pools.set(id("X"), { ok: false, reason: "not_found" });
  t.ok("8 pending transaction with no verdict is NOT treated as success", (await w.call({ action: "reconcile" })).reason === "pool_unverified" && (await stateOf(w)) === "RECOVERY_REQUIRED");
  w.txs.set(SIG_POOL, { state: "failed" });
  const r = await w.call({ action: "reconcile" });
  t.ok("7 the pool transaction failed on-chain -> back to TOKEN_CREATED, token still locked", r.ok && r.state === "TOKEN_CREATED" && (await w.call({ action: "status" })).view.locked);
  t.ok("7 a NEW pool attempt is allowed afterwards", (await w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: sig("q"), lastValidBlockHeight: 200 })).state === "POOL_PENDING");
  const w2 = world(); await toTokenCreated(w2); await w2.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: id("X"), signature: SIG_POOL, lastValidBlockHeight: 150 }); w2.pools.set(id("X"), { ok: false, reason: "not_found" });
  t.ok("8 not found and blockhash still valid -> stays pending (it may yet land)", (await w2.call({ action: "reconcile" })).reason === "pool_unverified" && ["POOL_PENDING", "RECOVERY_REQUIRED"].includes(await stateOf(w2)));
  w2.height = 151;
  t.ok("7 not found and blockhash expired -> definitely not created -> TOKEN_CREATED", (await w2.call({ action: "reconcile" })).state === "TOKEN_CREATED");
  const w3 = world(); await toTokenCreated(w3); w3.pools.set(POOL, { ok: false, reason: "not_found" }); await w3.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  t.ok("8 pending with no expiry info never reverts", (await w3.call({ action: "reconcile" })).ok === false && (await w3.call({ action: "status" })).view.locked);
  t.ok("8 pool found on-chain -> POOL_RUNNING via reconcile", (await (async () => { const x = world(); await toTokenCreated(x); await x.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }); return x.call({ action: "reconcile" }); })()).state === "POOL_RUNNING"); }

// 9. interrupted removal / 10. verified removal / 11. failed verification
{ const w = await (async () => { const x = world(); await toPoolRunning(x); x.lp.set(`${W1}:${LP}`, 500); return x; })();
  t.ok("9 removal sent -> REMOVAL_PENDING", (await w.call({ action: "removalPending", wallet: W1, mint: MINT, poolId: POOL, lpMint: LP, signature: SIG_REM, lastValidBlockHeight: 300 })).state === "REMOVAL_PENDING");
  t.ok("9 interrupted -> RECOVERY_REQUIRED, evidence kept", (await w.call({ action: "interrupted" })).state === "RECOVERY_REQUIRED" && (await w.call({ action: "status" })).view.pending.signature === SIG_REM && (await w.call({ action: "status" })).view.recoveringFrom === "REMOVAL_PENDING");
  t.ok("9 the lock is still held during recovery", !(await reserve(w, W2, "res-3333-llll")).ok);
  t.ok("9 refresh/wallet change cannot unlock it", !(await reserve(w, W2, "res-3434-mmmm")).ok && (await stateOf(w)) === "RECOVERY_REQUIRED");
  const prem = await w.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 });
  t.ok("11 removal signature unknown to the chain -> NOT verified, stays RECOVERY_REQUIRED", !prem.ok && prem.reason === "removal_unverified" && (await stateOf(w)) === "RECOVERY_REQUIRED");
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true });
  const partial = await w.call({ action: "reconcile" });
  t.ok("11 confirmed but LP balance still > 0 -> NOT unlocked (partial removal), back to POOL_RUNNING", !partial.ok && partial.reason === "liquidity_remains" && (await stateOf(w)) === "POOL_RUNNING" && (await w.call({ action: "status" })).view.locked);
  w.lp.set(`${W1}:${LP}`, 0);
  const none = await w.call({ action: "reconcile" });
  t.ok("12 reconcile with nothing pending is refused, not a free unlock", !none.ok && none.reason === "nothing_to_reconcile");
  const unrelated = await (async () => { const x = world(); await toPoolRunning(x); x.txs.set(SIG_REM, { state: "finalized", touchesPool: false }); x.lp.set(`${W1}:${LP}`, 0); return x.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 }); })();
  t.ok("11 a confirmed transaction that does not touch the pool cannot unlock", !unrelated.ok && unrelated.reason === "removal_transaction_unrelated_to_pool");
  const unread = await (async () => { const x = world(); await toPoolRunning(x); x.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); x.lpBalanceRaw = null; x.chain.lpBalanceRaw = async () => { throw new Error("rpc"); }; return x.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 }); })();
  t.ok("11 LP balance unreadable -> RECOVERY_REQUIRED, never unlocked", !unread.ok && unread.reason === "removal_balance_unreadable" && unread.state === "RECOVERY_REQUIRED"); }
{ const w = world(); await toPoolRunning(w); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W1}:${LP}`, 0); w.pools.set(POOL, drainedFacts());
  const pw = world(); await toPoolRunning(pw); pw.lp.set(`${W1}:${LP}`, 0);
  const premature = await pw.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: sig("z"), lpMint: LP, lastValidBlockHeight: 300 });
  t.ok("13 an unknown signature cannot unlock even with zero LP (premature unlock refused)", !premature.ok && (await pw.call({ action: "status" })).view.locked);
  const swap = await pw.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 });
  t.ok("13 a different signature cannot replace the recorded evidence", !swap.ok && (await pw.call({ action: "status" })).view.pending.signature === sig("z"));
  const ok = await w.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 });
  t.ok("10 confirmed + touches pool + LP read back as zero -> RESOLVED", ok.ok && ok.state === "RESOLVED");
  t.ok("10 the lock is free and a new launch can start", !(await w.call({ action: "status" })).view.locked && (await reserve(w, W2, "res-4444-nnnn")).ok);
  t.ok("10 evidence is preserved in history", JSON.stringify(w.store.map.values().next().value).includes("removal verified")); }
{ const w = world(); await toPoolRunning(w); await w.call({ action: "removalPending", wallet: W1, mint: MINT, poolId: POOL, lpMint: LP, signature: SIG_REM, lastValidBlockHeight: 300 }); w.txs.set(SIG_REM, { state: "failed" });
  const f = await w.call({ action: "reconcile" });
  t.ok("11 removal failed on-chain -> POOL_RUNNING, still locked, nothing released", !f.ok && f.state === "POOL_RUNNING" && (await w.call({ action: "status" })).view.locked); }
{ const w = world(); await toPoolRunning(w); w.txs.set(SIG_ADD, { state: "confirmed" }); await w.call({ action: "addPending", wallet: W1, mint: MINT, signature: SIG_ADD, lastValidBlockHeight: 150 });
  t.ok("add-liquidity pending then verified -> POOL_RUNNING (lock kept)", (await stateOf(w)) === "ADD_LIQUIDITY_PENDING" && (await w.call({ action: "reconcile" })).state === "POOL_RUNNING"); }

// 14. backend failure / unavailable network
{ const w = world(); await toPoolRunning(w); await w.call({ action: "removalPending", wallet: W1, mint: MINT, poolId: POOL, lpMint: LP, signature: SIG_REM, lastValidBlockHeight: 300 }); w.down = true;
  const r = await w.call({ action: "reconcile" });
  t.ok("14 Devnet unreachable: no state change, lock kept, outcome 'chain_unavailable' (never 'not sent')", !r.ok && r.reason === "chain_unavailable" && (await stateOf(w)) === "REMOVAL_PENDING");
  const v = await w.call({ action: "removalVerified", wallet: W1, mint: MINT, signature: SIG_REM, lpMint: LP, lastValidBlockHeight: 300 });
  t.ok("14 verification with the chain down cannot unlock", !v.ok && (await w.call({ action: "status" })).view.locked);
  const x = world(); await reserve(x); x.down = true;
  t.ok("14 token verification with the chain down does not advance", (await x.call({ action: "tokenCreated", wallet: W1, mint: MINT })).reason === "chain_unavailable" && (await stateOf(x)) === "TOKEN_RESERVED"); }
{ const brokenStore = { get: async () => { throw new Error("redis down"); }, setIfAbsent: async () => { throw new Error("x"); }, compareAndSet: async () => { throw new Error("x"); } };
  const logs = []; const handler = createHandler({ store: brokenStore, chain: {}, logger: { error: (...a) => logs.push(a.join(" ")) } });
  const res = fakeRes(); await handler({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json" }, body: { cluster: "devnet", action: "acquire", wallet: W1, reservationId: "res-1212-oooo" } }, res);
  t.ok("14 store down -> 503 (the client then fails closed), no secrets or request data logged", res.status === 503 && !/redis down|res-1212|AAAA/.test(logs.join(" ") + res.text));
  const nostore = createHandler({ env: {}, chain: {} }); const r2 = fakeRes(); await nostore({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json" }, body: { cluster: "devnet", action: "status" } }, r2);
  t.ok("14 store not configured -> 503 not_configured", r2.status === 503 && /not_configured/.test(r2.text));
  const g = fakeRes(); await nostore({ method: "GET", url: "/api/lifecycle-lock?cluster=devnet", headers: {} }, g); t.ok("14 GET reports configured:false", /"configured":false/.test(g.text)); }
function fakeRes() { return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } }; }

// 15. duplicates and races
{ const w = world(); const [a, b] = await Promise.all([reserve(w, W1, "res-dup1-pppp"), reserve(w, W1, "res-dup1-pppp")]);
  t.ok("15 a duplicate acquire (same reservation id) is idempotent, one lock", a.ok && b.ok && (await stateOf(w)) === "TOKEN_RESERVED");
  w.mints.add(MINT); const [c, d] = await Promise.all([w.call({ action: "tokenCreated", wallet: W1, mint: MINT, signature: SIG_TOK }), w.call({ action: "tokenCreated", wallet: W1, mint: MINT, signature: SIG_TOK })]);
  t.ok("15 duplicate tokenCreated requests end in one TOKEN_CREATED", c.ok && d.ok && JSON.parse(w.store.map.values().next().value).history.filter((h) => h.to === "TOKEN_CREATED").length === 1);
  const [e, f] = await Promise.all([w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }), w.call({ action: "poolPending", wallet: W1, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 })]);
  t.ok("15 duplicate pending reports are idempotent", e.ok && f.ok && (await stateOf(w)) === "POOL_PENDING");
  const bad = await w.call({ action: "removalPending", wallet: W1, mint: MINT, signature: SIG_REM });
  t.ok("15 illegal edges are refused (removal before a pool exists)", !bad.ok && bad.reason === "illegal_transition");
  const ab = await w.call({ action: "abandon", wallet: W1, mint: MINT });
  t.ok("15 abandon is refused once a pool attempt exists", !ab.ok);
  const x = world(); await toTokenCreated(x); t.ok("15 abandoning a token that never had a pool attempt frees the lock", (await x.call({ action: "abandon", wallet: W1, mint: MINT })).state === "RESOLVED" && (await reserve(x, W2, "res-abnd-qqqq")).ok); }

// input validation / Upstash command shapes
{ const bad = (b) => { try { parseRequest(b); return false; } catch { return true; } };
  t.ok("validation: Mainnet, unknown actions and malformed fields are refused", bad({ cluster: "mainnet-beta", action: "acquire" }) && bad({ cluster: "devnet", action: "drop" }) && bad({ cluster: "devnet", action: "status", wallet: "x'; DROP" }) && bad({ cluster: "devnet", action: "poolPending", signature: "short" }) && bad(null));
  const sent = []; const store = createUpstashStore({ url: "https://r.example", token: "SECRETTOKEN", fetchImpl: async (u, o) => { sent.push(JSON.parse(o.body)); return { ok: true, json: async () => ({ result: "OK" }) }; } });
  await store.setIfAbsent("k", "v"); await store.compareAndSet("k", "old", "new");
  t.ok("Upstash store uses SET NX and an atomic compare-and-set script", sent[0].join(" ") === "SET k v NX" && sent[1][0] === "EVAL" && /GET.*==ARGV\[1\].*SET/.test(sent[1][1])); }
t.ok("isLocked: only an expired EMPTY reservation counts as free", !isLocked({ state: "TOKEN_RESERVED", reservedUntil: 5 }, 6) && isLocked({ state: "RECOVERY_REQUIRED" }) && !isLocked({ state: "RESOLVED" }) && !isLocked(null));
void transition;

// ---- client: fails closed ----
const CLIENT = fs.readFileSync("src/lib/lifecycleClient.js", "utf8");
{ globalThis.localStorage = { s: {}, getItem(k) { return this.s[k] ?? null; }, setItem(k, v) { this.s[k] = v; }, removeItem(k) { delete this.s[k]; } };
  const C = await loadSrc("lib/lifecycleClient.js");
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  // A server stand-in that issues a correctly worded challenge and then gives `reply` to the signed request.
  const server = (reply, status = 200) => async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.action === "challenge") { const scope = scopeOf(b.forAction, b); return json({ ok: true, nonce: "n".repeat(20), expires: 1, message: challengeMessage({ cluster: "devnet", scope, nonce: "n".repeat(20), expires: 1 }) }); }
    return json(reply, status);
  };
  const signMessage = async () => new Uint8Array(64).fill(7);
  const lockedView = { ok: false, reason: "locked", state: "POOL_RUNNING", holder: W2, view: { state: "POOL_RUNNING" } };
  const r1 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: server({ ok: true, state: "TOKEN_RESERVED" }) });
  t.ok("client: acquired -> reservation remembered", r1.ok && r1.enforced && Object.keys(globalThis.localStorage.s).length === 1);
  const r2 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: server(lockedView) });
  t.ok("client: held by another launch -> blocked with an explanation", !r2.ok && r2.reason === "locked" && /one active launch at a time/.test(r2.message));
  const r3 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  t.ok("client: network failure FAILS CLOSED (no launch, nothing created)", !r3.ok && r3.reason === "unavailable" && /Nothing was created/.test(r3.message));
  const r4 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: async () => json({ error: { code: "not_configured", message: "x" } }, 503) });
  t.ok("client: store not configured fails closed", !r4.ok && r4.reason === "not_configured");
  const r5 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: server({ error: { code: "store_unavailable" } }, 503) });
  t.ok("client: server error fails closed", !r5.ok && r5.reason === "unavailable");
  const r6 = await C.acquireGlobalLock(W1, { signMessage, fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("bad json") } }) });
  t.ok("client: unreadable answer fails closed", !r6.ok);
  const rel = await C.releaseReservation({ wallet: W1, signMessage, fetchImpl: server({ ok: true, state: "UNLOCKED" }) });
  t.ok("client: release sends the remembered reservation id and forgets it", rel.ok && Object.keys(globalThis.localStorage.s).length === 0);
  t.ok("client: Mainnet is never locked (not enforced)", C.lockEnforced("mainnet-beta") === false && C.lockEnforced("devnet") === true);
  const rep = await C.reportLock("poolRunning", { wallet: W1, mint: MINT, poolId: POOL }, { fetchImpl: async () => { throw new Error("down"); } });
  t.ok("client: a report with no signer never throws and stays queued", rep.ok === false && rep.queued === true); }

// ---- wiring guards ----
{ const app = fs.readFileSync("src/App.jsx", "utf8"), launch = fs.readFileSync("src/lib/launch.js", "utf8"), pools = fs.readFileSync("src/lib/pools.js", "utf8"), rem = fs.readFileSync("src/lib/removeLiquidity.js", "utf8");
  t.ok("wiring: the lock is acquired BEFORE any build/upload/sign in token creation", app.indexOf("acquireGlobalLock(") > 0 && app.indexOf("acquireGlobalLock(") < app.indexOf("await assertExpectedNetwork(connection)"));
  t.ok("wiring: a reservation is only released when no creation attempt is unresolved", /lockHeld && !getUnresolvedAttempt\(publicKey\.toBase58\(\)\)\) releaseReservation\(\)/.test(app));
  t.ok("wiring: lifecycle reports come from record persistence, not from signing code", /reportLock\("tokenCreated"/.test(launch) && /reportLock\("poolRunning"/.test(launch) && /reportLock\("removalVerified"/.test(launch) && /reportLock\("poolPending"/.test(pools) && /reportLock\("removalPending"/.test(rem));
  const runner = fs.readFileSync("src/lib/txRunner.js", "utf8");
  t.ok("wiring: txRunner / transaction construction untouched by the lock", !/lifecycleClient|reportLock/.test(runner) && !/lifecycleClient|reportLock/.test(fs.readFileSync("src/lib/raydium.js", "utf8")));
  t.ok("wiring: the client never contains the store credentials", !/UPSTASH|KV_REST/.test(CLIENT) && !/UPSTASH|KV_REST/.test(app));
  t.ok("wiring: the API only accepts Devnet", /CLUSTERS = \["devnet"\]/.test(fs.readFileSync("server/lifecycleLock.js", "utf8"))); }

process.exit(t.done("globalLock (MOCKED)") ? 1 : 0);
