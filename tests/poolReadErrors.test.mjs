// MOCKED (real server code + in-memory store + fake Devnet RPC/fetch + fake wallet; no transaction is created, signed, simulated or
// sent, and nothing reaches a real network). Issue: "The pool couldn't be read right now. Nothing was registered."
// A temporary Devnet/RPC failure, an internal failure and genuinely invalid pool data are told apart, temporary RPC failures are
// retried a bounded number of times, and an unverified pool is never registered.
import { makeRunner, loadSrc, storage } from "./load.mjs";
import { evaluatePool } from "../src/lib/poolEvidence.js";
import { createChain } from "../server/lifecycleLock.js";
import { A, POOL, MINT, id, world } from "./lockWorld.mjs";
const t = makeRunner();

// ---- evaluatePool: kind of failure ----
const derive = () => "x";
const rpcErr = Object.assign(new Error("rpc 429"), { rpc: true });
{ const r = await evaluatePool({ poolId: POOL, programId: "P", derive, reads: { account: async () => { throw rpcErr; } } });
  t.ok("a Devnet read failure is 'unreadable' of kind rpc, never a pass", r.ok === false && r.reason === "unreadable" && r.kind === "rpc" && /429/.test(r.detail)); }
{ const r = await evaluatePool({ poolId: POOL, programId: "P", derive, reads: { account: async () => { throw new TypeError("boom"); } } });
  t.ok("any other exception is 'unreadable' of kind internal", r.ok === false && r.reason === "unreadable" && r.kind === "internal"); }
{ const r = await evaluatePool({ poolId: POOL, programId: "P", reads: {} });
  t.ok("no derivation available -> internal, fails closed", r.ok === false && r.reason === "unreadable" && r.kind === "internal"); }
{ const r = await evaluatePool({ poolId: POOL, programId: "P", derive, reads: { account: async () => null } });
  t.ok("a missing account is a verdict (not_found), not a read failure", r.reason === "not_found" && r.kind === undefined); }
{ const r = await evaluatePool({ poolId: POOL, programId: "P", derive, reads: { account: async () => ({ owner: "Other", data: new Uint8Array(400) }) } });
  t.ok("a wrong-program account is a verdict (not_cpmm), not a read failure", r.reason === "not_cpmm" && r.kind === undefined); }

// ---- the real Devnet reader: bounded retry of temporary failures only ----
const resp = (status, body) => ({ ok: status < 400, status, json: async () => body });
const okBody = { result: { value: { owner: "11111111111111111111111111111111", data: ["", "base64"] } } };
const chainWith = (steps, extra = {}) => { const calls = []; const fetchImpl = async () => { calls.push(1); const s = steps[Math.min(calls.length - 1, steps.length - 1)]; if (s === "net") throw new TypeError("fetch failed"); return s; };
  return { calls, chain: createChain({ fetchImpl, retryDelayMs: 1, sleep: async () => {}, ...extra }) }; };
const fail = async (c) => { try { await c.chain.mintExists(MINT); return null; } catch (e) { return e; } };
{ const c = chainWith([resp(429, {}), resp(200, okBody)]); const r = await c.chain.mintExists(MINT);
  t.ok("HTTP 429 once then success: retried, answer returned", r === false && c.calls.length === 2); }
{ const c = chainWith(["net", resp(200, okBody)]); await c.chain.mintExists(MINT);
  t.ok("a network error once then success: retried", c.calls.length === 2); }
{ const c = chainWith([resp(503, {})]); const e = await fail(c);
  t.ok("a persistent 503: retried exactly once more, then an rpc-tagged error", c.calls.length === 2 && e?.rpc === true && /503/.test(e.message)); }
{ const c = chainWith([resp(200, { error: { code: -32602 } })]); const e = await fail(c);
  t.ok("a non-temporary RPC error is NOT retried", c.calls.length === 1 && e?.rpc === true); }
{ const c = chainWith([resp(200, { error: { code: -32005 } }), resp(200, okBody)]); await c.chain.mintExists(MINT);
  t.ok("an RPC rate-limit code is retried", c.calls.length === 2); }
{ const c = chainWith([resp(500, {})], { retries: 0 }); await fail(c); t.ok("retries are configurable and bounded", c.calls.length === 1); }
{ const c = chainWith([resp(429, {})]); const r = await c.chain.pool(POOL);
  t.ok("pool(): a failing Devnet never throws and never passes", r.ok === false && r.reason === "unreadable" && ["rpc", "internal"].includes(r.kind)); }

// ---- what the person is told, and that nothing is registered ----
const C = await loadSrc("lib/lifecycleClient.js");
const fresh = (w) => { C.resetLockAuthForTests(); storage.clear(); C.setLifecycleSigner(w.signer(A)); };
const sm = (w) => w.signer(A).signMessage;
{ const w = world(); fresh(w); w.pool = { ok: false, reason: "unreadable", kind: "rpc", detail: "rpc 429" };
  const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("RPC failure: says Devnet didn't answer, not a verdict on the pool, retryable", !r.ok && r.kind === "rpc" && r.retryable === true && /Devnet didn't answer/.test(r.message) && /Nothing was registered/.test(r.message) && /isn't a verdict/.test(r.message));
  const reg = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: sm(w) }, w.opts);
  t.ok("...and registering during an RPC failure registers nothing", !reg.ok && w.record() === null && /Nothing was registered/.test(reg.message)); }
{ const w = world(); fresh(w); w.pool = { ok: false, reason: "unreadable", kind: "internal", detail: "x" };
  const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("internal failure: says so, still not a verdict on the pool, retryable", !r.ok && /internal error/.test(r.message) && /isn't a verdict/.test(r.message) && r.retryable === true); }
for (const [reason, re] of [["not_found", /No pool was found/], ["not_cpmm", /isn't a pool BALNEX can verify \(not_cpmm\)/], ["lp_supply_inconsistent", /isn't a pool BALNEX can verify \(lp_supply_inconsistent\)/], ["bad_layout", /isn't a pool BALNEX can verify \(bad_layout\)/]]) {
  const w = world(); fresh(w); w.pool = { ok: false, reason, detail: "d" };
  const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok(`invalid pool data (${reason}) is a clear verdict, NOT retryable, nothing registered`, !r.ok && re.test(r.message) && r.retryable === false && w.record() === null); }
{ const w = world(); fresh(w); w.netDown = true; const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("BALNEX's own endpoint down: retried once, then a distinct 'couldn't reach' message", !r.ok && r.reason === "unavailable" && w.fetches === 2 && /couldn't reach its pool check/.test(r.message) && r.retryable === true); }
{ const w = world(); fresh(w); let n = 0; const real = w.chain.pool; w.chain.pool = async (p) => (++n === 1 ? { ok: false, reason: "unreadable", kind: "rpc", detail: "rpc 429" } : real(p));
  const first = await C.inspectPoolReadOnly(POOL, w.opts); const second = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("a failed read is never cached: the next attempt reads again and succeeds", !first.ok && second.ok && second.cached === false); }
{ const w = world(); fresh(w); const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: sm(w) }, w.opts);
  t.ok("control: a verified pool still registers exactly as before", r.ok && w.record().poolId === POOL); }
{ const w = world(); fresh(w); w.pool = { ok: false, reason: "lp_supply_inconsistent", detail: "d" };
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: sm(w) }, w.opts);
  t.ok("an unverified pool (failed evidence check) is never registered", !r.ok && w.record() === null); }
t.done("poolReadErrors (MOCKED)");
