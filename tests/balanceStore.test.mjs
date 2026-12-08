// SOL balance reads: the shared store (failed read, retry, success, dedupe, stale results, subscription lifecycle) and
// how an unknown / insufficient balance is treated by the existing gates. MOCKED: the read, the websocket and the timer
// are fakes; no RPC and no wallet are involved. Source guards check the pages show the error + Retry and re-read the
// balance right before signing. They do NOT render the pages or prove behaviour against a real RPC.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
const B = await loadSrc("lib/balanceStore.js", "");
const SOL = await loadSrc("lib/solAmount.js", "");
const COST = await loadSrc("lib/creationCost.js", "");
const liq = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
const app = fs.readFileSync("src/App.jsx", "utf8");
const hook = fs.readFileSync("src/lib/useSolBalance.js", "utf8");

function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function harness(script) {
  const calls = { reads: 0, watchStarts: 0, watchStops: 0, timersSet: 0, timersCleared: 0 };
  let tick = null;
  let push = null;
  const store = B.createBalanceStore({
    read: () => { calls.reads += 1; return script(calls.reads); },
    watch: (cb) => { calls.watchStarts += 1; push = cb; return () => { calls.watchStops += 1; }; },
    setTimer: (fn) => { calls.timersSet += 1; tick = fn; return 1; },
    clearTimer: () => { calls.timersCleared += 1; },
  });
  return { store, calls, tick: () => tick(), push: (v) => push(v) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

// ---- failed read, retry, success ----
{ const h = harness((n) => (n === 1 ? Promise.reject(new Error("429 Too Many Requests")) : Promise.resolve(2_000_000_000)));
  const unsub = h.store.subscribe(() => {});
  await settle();
  let s = h.store.getState();
  t.ok("a failed read shows an error and the balance stays UNKNOWN (null), not zero and not 'enough'", s.status === "error" && s.lamports === null && /429/.test(s.error));
  await h.store.refresh();
  s = h.store.getState();
  t.ok("manual Retry reads again and, on success, clears the error and sets the exact balance", s.status === "ok" && s.lamports === 2_000_000_000 && s.error === "");
  unsub(); }

// ---- loading state ----
{ const d = deferred();
  const h = harness(() => d.promise);
  h.store.subscribe(() => {});
  t.ok("while a read is running the state is 'loading' with no balance", h.store.getState().status === "loading" && h.store.getState().lamports === null);
  d.resolve(5);
  await settle();
  t.ok("when it finishes the state is 'ok'", h.store.getState().status === "ok" && h.store.getState().lamports === 5); }

// ---- failure after a good read keeps the last good value but reports the error ----
{ const h = harness((n) => (n === 1 ? Promise.resolve(1_000_000_000) : Promise.reject(new Error("RPC down"))));
  h.store.subscribe(() => {});
  await settle();
  await h.store.refresh();
  const s = h.store.getState();
  t.ok("a later failed poll keeps the last good balance and shows the error (nothing is invented)", s.status === "error" && s.lamports === 1_000_000_000 && /RPC down/.test(s.error)); }

// ---- sharing / de-duplication ----
{ const d = deferred();
  const h = harness(() => d.promise);
  const a = h.store.subscribe(() => {});
  const b = h.store.subscribe(() => {});
  const c = h.store.subscribe(() => {});
  h.store.refresh(); h.store.refresh();
  t.ok("three listeners and repeated refreshes make ONE read while it is running", h.calls.reads === 1);
  t.ok("three listeners share ONE websocket subscription and ONE timer", h.calls.watchStarts === 1 && h.calls.timersSet === 1);
  d.resolve(7); await settle();
  a(); b();
  t.ok("the subscription stays while any listener remains", h.calls.watchStops === 0 && h.calls.timersCleared === 0);
  c();
  t.ok("the last listener leaving stops the timer and the subscription", h.calls.watchStops === 1 && h.calls.timersCleared === 1); }

// ---- stale results ----
{ const first = deferred();
  const h = harness((n) => (n === 1 ? first.promise : Promise.resolve(9)));
  h.store.subscribe(() => {});
  h.push(3_000_000_000); // a newer pushed value arrives while the first read is still running
  first.resolve(1_000_000_000);
  await settle();
  t.ok("an older read finishing late never overwrites a newer pushed balance", h.store.getState().lamports === 3_000_000_000); }
{ const h = harness(() => Promise.resolve(10));
  h.store.subscribe(() => {});
  await settle();
  h.push(11);
  t.ok("a websocket push updates the balance and clears any error", h.store.getState().lamports === 11 && h.store.getState().error === ""); }
{ const h = harness(() => Promise.resolve(10));
  h.store.subscribe(() => {}); await settle();
  h.tick(); await settle();
  t.ok("the fallback timer triggers another read", h.calls.reads === 2); }

// ---- how unknown / insufficient balances are treated by the gates ----
const ev = (amount, balance, o = {}) => SOL.evaluateSolAmount(amount, { balanceLamports: balance, reserveLamports: 5_000_000n, requireBalance: true, ...o });
t.ok("Create Pool gate: unknown balance (null) blocks and is never 'enough'", (() => { const r = ev("0.1", null); return !r.canProceed && r.kind === "balance_unknown"; })());
t.ok("Create Pool gate: insufficient balance blocks", (() => { const r = ev("1", 1_000_000_000); return !r.canProceed && (r.kind === "exceeds_balance" || r.kind === "insufficient_fees"); })());
t.ok("Create Pool gate: sufficient balance passes", ev("0.1", 2_000_000_000).canProceed === true);
t.ok("Create Pool gate: a valid amount still cannot proceed while the balance is unknown, even for tiny amounts", !ev("0.000000001", undefined).canProceed);
{ const costs = COST.sumCreationCosts({ mintRent: 1461600, tokenAccountRent: 2039280, metadataRent: 5616720 });
  const f = (x) => String(x);
  t.ok("Create Token gate: unknown balance blocks", COST.checkCreationBalance({ balanceLamports: null, costs, format: f }).kind === "balance_unknown");
  t.ok("Create Token gate: insufficient balance blocks, sufficient passes", !COST.checkCreationBalance({ balanceLamports: 1000, costs, format: f }).ok && COST.checkCreationBalance({ balanceLamports: 100_000_000, costs, format: f }).ok); }

// ---- pages: error + Retry shown, balance re-read right before signing, hook shares one store ----
t.ok("Liquidity shows the read error and a Retry button wired to the shared refresh", /Couldn't read your SOL balance: \$\{balanceError\}/.test(liq) && /data-testid="balance-retry"[\s\S]{0,200}onClick=\{retryBalance\}/.test(liq));
t.ok("Create page shows the read error and a Retry button too", /Couldn't read your SOL balance: \$\{balanceError\}/.test(app) && /data-testid="balance-retry"[\s\S]{0,200}onClick=\{retryBalance\}/.test(app));
t.ok("Create Pool re-reads the live balance right before the wallet is asked to sign, and stops if it can't", /liveBalance = await connection\.getBalance\(publicKey, "confirmed"\)[\s\S]{0,400}Nothing was sent[\s\S]{0,300}BigInt\(liveBalance\) </.test(liq) && /async function handleConfirmPool[\s\S]*liveBalance[\s\S]*signSendConfirm/.test(liq));
t.ok("Create Token still re-reads a fresh balance inside createToken", /freshBalance = await connection\.getBalance\(publicKey, "confirmed"\)/.test(app));
t.ok("the hook uses one shared store per network + wallet", /createBalanceStore/.test(hook) && /stores\.get\(key\)/.test(hook) && /useSyncExternalStore/.test(hook));
t.ok("the Review button is still disabled by the balance gate (poolBlock), not enabled by an error", /disabled=\{busy \|\| Boolean\(poolBlock\)\}/.test(liq));
process.exit(t.done("balanceStore") ? 1 : 0);
