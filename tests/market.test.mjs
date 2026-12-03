// Trending / market-data tests. EVERYTHING HERE IS MOCKED: a fake global fetch plays DexScreener. These check
// which URLs BALNEX requests, how it filters and chunks candidates, and how errors are reported. They do not
// prove anything about the live DexScreener API, its rate limits, or its response format today.
import { loadSrc, makeRunner } from "./load.mjs";

const prelude = `const TRENDING = { requestTimeoutMs: 200, maxCandidates: 90 };
const rankPairs = (pairs, sources) => ({ coins: pairs.map((p) => ({ address: p.baseToken?.address })), stats: { pairsReceived: pairs.length }, });`;
const M = await loadSrc("lib/market.js", prelude);
const P = await loadSrc("lib/marketPoller.js");
const t = makeRunner();

const calls = [];
const install = (handler) => { calls.length = 0; globalThis.fetch = async (url, opts) => { calls.push(String(url)); return handler(String(url), opts); }; };
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const addrs = (n, chain = "solana", p = "A") => Array.from({ length: n }, (_, i) => ({ chainId: chain, tokenAddress: `${p}${i}` }));
const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---- network separation ----
install((url) => (url.includes("/tokens/v1/") ? json([{ baseToken: { address: "A0" } }]) : json([...addrs(2), ...addrs(2, "ethereum", "E"), ...addrs(1, "bsc", "B")])));
{
  const r = await M.fetchMarket();
  const market = calls.filter((c) => c.includes("/tokens/v1/"));
  t.ok("only api.dexscreener.com is contacted", calls.every((c) => c.startsWith("https://api.dexscreener.com/")));
  t.ok("market lookups use the 'solana' (mainnet) path only", market.length === 1 && market[0].startsWith("https://api.dexscreener.com/tokens/v1/solana/"));
  t.ok("non-Solana candidates are never looked up", !market[0].includes("E0") && !market[0].includes("B0") && market[0].endsWith("A0,A1"));
  t.ok("no request mentions devnet (Devnet tokens can't be queried or presented as market data)", calls.every((c) => !/devnet/i.test(c)));
  t.ok("result returned", Array.isArray(r.coins));
}
// ---- chunking: 30 addresses per call ----
install((url) => (url.includes("/tokens/v1/") ? json([]) : json(addrs(75))));
{
  await M.fetchMarket();
  const market = calls.filter((c) => c.includes("/tokens/v1/")).map((c) => c.split("/solana/")[1].split(",").length);
  t.ok("75 candidates -> market calls of 30, 30, 15", market.join() === "30,30,15");
}
// ---- errors ----
install(() => json({}, 429));
{
  const e = await fails(M.fetchMarket());
  t.ok("429 on every call: rate-limit error that says so", e instanceof M.MarketError && e.rateLimited === true && /rate-limiting/.test(e.message));
}
install(() => json({}, 503));
{ const e = await fails(M.fetchMarket()); t.ok("HTTP 503: clear error with status, not 'no coins'", e instanceof M.MarketError && e.status === 503 && /503/.test(e.message)); }
install(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad"); } }));
{ const e = await fails(M.fetchMarket()); t.ok("malformed JSON: reported as malformed", e instanceof M.MarketError && /malformed/.test(e.message)); }
install(() => { throw new TypeError("fetch failed"); });
{ const e = await fails(M.fetchMarket()); t.ok("network failure: 'Couldn't reach DexScreener'", e instanceof M.MarketError && /Couldn't reach/.test(e.message)); }
install((url, opts) => (url.includes("/tokens/v1/") ? new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))) : json(addrs(2))));
{ const e = await fails(M.fetchMarket()); t.ok("a hung market request times out with its own message", e instanceof M.MarketError && /timed out/.test(e.message)); }
// ---- partial data ----
let n = 0;
install((url) => { if (url.includes("/tokens/v1/")) return json([{ baseToken: { address: "A0" } }]); n += 1; return n === 1 ? json({}, 500) : json(addrs(2)); });
{ const r = await M.fetchMarket(); t.ok("one discovery call failing still returns data, flagged partial", r.partial === true && r.coins.length === 1); }
install((url) => (url.includes("/tokens/v1/") ? (calls.filter((c) => c.includes("/tokens/v1/")).length === 2 ? json({}, 500) : json([{ baseToken: { address: "A0" } }])) : json(addrs(60))));
{ const r = await M.fetchMarket(); t.ok("one failed market chunk: remaining data returned, flagged partial", r.partial === true && r.coins.length >= 1); }
install((url) => (url.includes("/tokens/v1/") ? json({}, 500) : json(addrs(5))));
{ const e = await fails(M.fetchMarket()); t.ok("every market chunk failing is an error, never an empty 'no coins' list", e instanceof M.MarketError); }
install(() => json([]));
{ const r = await M.fetchMarket(); t.ok("no candidates: an honest empty result (no fabricated coins)", r.coins.length === 0 && r.candidates === 0); }
install(() => json({ unexpected: true }));
{ const r = await M.fetchMarket(); t.ok("unexpected response shape is treated as no data, not a crash", r.coins.length === 0); }

// ---- poller: keeps last good data and flags it stale; backs off after 429 ----
{
  let clock = 1000, mode = "ok", fetched = 0;
  const poller = P.createPoller({
    fetcher: async () => { fetched += 1; if (mode === "429") throw Object.assign(new Error("DexScreener is rate-limiting requests."), { rateLimited: true }); if (mode === "err") throw new Error("down"); return { coins: [1] }; },
    intervalMs: 1000, staleAfterMs: 5000, backoffMs: 10000, now: () => clock, setTimer: () => 1, clearTimer: () => {},
  });
  await poller.refresh();
  t.ok("good refresh: data present, not stale", poller.getState().data?.coins.length === 1 && !poller.getState().stale);
  mode = "429"; clock += 100; await poller.refresh();
  t.ok("429: last good data kept, error shown, flagged stale", poller.getState().data !== null && /rate-limiting/.test(poller.getState().error) && poller.getState().stale);
  const before = fetched; clock += 100; await poller.refresh();
  t.ok("during back-off no request is made", fetched === before);
  clock += 20000; mode = "ok"; await poller.refresh();
  t.ok("after back-off a good refresh clears the error", poller.getState().error === "" && !poller.getState().stale);
}
t.done("market (all mocked; not live DexScreener evidence)");
