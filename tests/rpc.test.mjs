import { loadSrc } from "./load.mjs";
const { createRpcFetch, parseRetryAfterMs, classifyRpcError, startRpcTrace, describeEndpoint } = await loadSrc("lib/rpc.js");
let pass = 0, fail = 0;
const check = (name, ok) => { ok ? pass++ : (fail++, console.log("FAIL", name)); };
const body = (m, p = []) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p });
const resp = (status, text = "{}", headers = {}) => new Response(text, { status, headers });
const mk = (handler, o = {}) => {
  const calls = []; const sleeps = [];
  const stats = { requests: 0, retries: 0, coalesced: 0, rateLimited: 0, failed: 0 };
  const f = createRpcFetch({ baseFetch: async (u, i) => { calls.push(i.body); return handler(calls.length, i); }, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, stats, ...o });
  return { f, calls, sleeps, stats };
};

// passthrough
{ const t = mk(() => resp(200, '{"result":1}')); const r = await t.f("u", { body: body("getSlot") }); check("passthrough", r.status === 200 && (await r.text()) === '{"result":1}' && t.calls.length === 1); }
// 429 then success, Retry-After honoured
{ const t = mk((n) => (n === 1 ? resp(429, "x", { "retry-after": "2" }) : resp(200))); const r = await t.f("u", { body: body("getLatestBlockhash") });
  check("retry on 429 succeeds", r.status === 200 && t.calls.length === 2 && t.stats.retries === 1);
  check("Retry-After honoured", t.sleeps[0] === 2000); }
// bounded: never retries forever, returns the real 429
{ const t = mk(() => resp(429, "Connection rate limits exceeded")); const r = await t.f("u", { body: body("getBalance") });
  check("bounded retries", t.calls.length === 4 && r.status === 429 && (await r.text()).includes("rate limits")); 
  check("exponential backoff with jitter", t.sleeps.length === 3 && t.sleeps[1] > t.sleeps[0] && t.sleeps[2] > t.sleeps[1]); }
// sends are never retried or coalesced
{ const t = mk(() => resp(429)); const r = await t.f("u", { body: body("sendTransaction", ["abc"]) }); check("sendTransaction not retried", t.calls.length === 1 && r.status === 429); }
{ const t = mk(() => resp(200)); await Promise.all([t.f("u", { body: body("sendTransaction", ["a"]) }), t.f("u", { body: body("sendTransaction", ["a"]) })]); check("sendTransaction not coalesced", t.calls.length === 2); }
{ const t = mk((n) => (n === 1 ? resp(429) : resp(200))); await t.f("u", { body: body("simulateTransaction", ["a"]) }); check("read-only simulate IS retried", t.calls.length === 2); }
// batch containing a send is also protected
{ const t = mk(() => resp(429)); await t.f("u", { body: JSON.stringify([{ method: "getSlot" }, { method: "sendTransaction" }]) }); check("batch with send not retried", t.calls.length === 1); }
// coalescing identical in-flight reads
{ let release; const gate = new Promise((r) => (release = r)); const t = mk(async () => { await gate; return resp(200, '{"ok":1}'); });
  const a = t.f("u", { body: body("getLatestBlockhash") }); const b = t.f("u", { body: body("getLatestBlockhash") }); const c = t.f("u", { body: body("getSlot") });
  release(); const rs = await Promise.all([a, b, c]);
  check("identical reads coalesced", t.calls.length === 2 && t.stats.coalesced === 1 && (await rs[0].text()) === '{"ok":1}' && (await rs[1].text()) === '{"ok":1}'); }
// not coalesced after completion (no stale cache)
{ const t = mk(() => resp(200)); await t.f("u", { body: body("getSlot") }); await t.f("u", { body: body("getSlot") }); check("no caching after completion", t.calls.length === 2); }
// concurrency cap
{ let cur = 0, peak = 0; const t = mk(async () => { cur++; peak = Math.max(peak, cur); await new Promise((r) => setTimeout(r, 5)); cur--; return resp(200); }, { maxConcurrent: 3 });
  await Promise.all(Array.from({ length: 12 }, (_, i) => t.f("u", { body: body("getBalance", [i]) }))); check("concurrency capped", peak <= 3 && t.calls.length === 12); }
// network error retried then surfaced
{ let n = 0; const t = mk(() => { n++; throw new TypeError("Failed to fetch"); }); let err; try { await t.f("u", { body: body("getSlot") }); } catch (e) { err = e; } check("network error bounded then thrown", err && n === 4); }
// tracing: per-method counts, retries, 429s, Retry-After
{ const t = mk((n) => (n === 1 ? resp(429, "x", { "retry-after": "1" }) : resp(200))); const tr = startRpcTrace();
  await t.f("u", { body: body("getAccountInfo") }); await t.f("u", { body: body("getBalance") }); const r = tr.stop();
  check("trace counts requests and methods", r.requests === 3 && r.byMethod.getAccountInfo === 2 && r.byMethod.getBalance === 1);
  check("trace records 429 + retry + Retry-After", r.rateLimited === 1 && r.retries === 1 && r.rateLimitedByMethod.getAccountInfo === 1 && r.retryAfterMs === 1000);
  await t.f("u", { body: body("getSlot") }); check("trace stops counting after stop()", tr.snapshot().requests === 3); }
check("endpoint label hides path/key", !describeEndpoint("https://x.example.com/v2/SECRETKEY?api-key=abc").includes("SECRET") && describeEndpoint("https://api.devnet.solana.com").includes("public"));
// helpers
check("parseRetryAfter seconds", parseRetryAfterMs("3") === 3000);
check("parseRetryAfter date", Math.abs(parseRetryAfterMs(new Date(5000).toUTCString(), 1000) - 4000) < 1000);
check("classify 429", classifyRpcError(new Error("429 — Connection rate limits exceeded")) === "rate_limit");
check("classify unavailable", classifyRpcError(new Error("Failed to fetch")) === "unavailable");
check("classify wallet error is other", classifyRpcError({ error: { code: -32603, message: "Unexpected error" } }) === "other");
console.log(`rpc request control (mocked fetch; not a live RPC test): ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
