import { loadSrc, makeRunner } from "./load.mjs";
const M = await loadSrc("lib/poolMetrics.js");
const t = makeRunner();
const near = (a, b) => Math.abs(a - b) < 1e-9;

t.ok("prices from reserves", near(M.currentPrices({ token: 1000, sol: 10 }).solPerToken, 0.01) && near(M.currentPrices({ token: 1000, sol: 10 }).tokenPerSol, 100));
t.ok("zero/missing reserves -> null (Unavailable)", M.currentPrices({ token: 0, sol: 1 }) === null && M.currentPrices(null) === null);
t.ok("initial price from deposits", near(M.initialPrices({ token: 500, sol: 5 }).solPerToken, 0.01));
t.ok("share of LP supply", near(M.lpShare(250n, 1000n), 0.25) && M.lpShare(1n, 0n) === null);

// unchanged pool, full ownership => P/L 0
let r = M.positionPnl({ reserves: { token: 1000, sol: 10 }, lpRaw: 1000n, lpSupply: 1000n, initial: { token: 1000, sol: 10 } });
t.ok("unchanged pool => 0 P/L, 0% ROI", r.available && near(r.pnlSol, 0) && near(r.roiPercent, 0));
// price doubled via trades: sol reserve 14.142, token 707.1 (k constant) => value up
r = M.positionPnl({ reserves: { token: 707.1068, sol: 14.1421 }, lpRaw: 1000n, lpSupply: 1000n, initial: { token: 1000, sol: 10 } });
t.ok("price up => positive estimate (valued at pool price)", r.available && r.pnlSol > 8 && r.pnlSol < 8.6, JSON.stringify(r));
t.ok("start value = 2 x initial SOL", near(r.valueStartSol, 20));
r = M.positionPnl({ reserves: { token: 1000, sol: 10 }, lpRaw: 500n, lpSupply: 1000n, initial: { token: 1000, sol: 10 } });
t.ok("half the LP => value is half (reflects position only)", near(r.valueNowSol, 10));
t.ok("no LP -> unavailable with reason", !M.positionPnl({ reserves: { token: 1, sol: 1 }, lpRaw: 0n, lpSupply: 10n, initial: { token: 1, sol: 1 } }).available);
t.ok("missing initial -> unavailable", !M.positionPnl({ reserves: { token: 1, sol: 1 }, lpRaw: 1n, lpSupply: 10n, initial: null }).available);
t.ok("empty pool -> unavailable", !M.positionPnl({ reserves: { token: 0, sol: 0 }, lpRaw: 1n, lpSupply: 10n, initial: { token: 1, sol: 1 } }).available);

t.ok("status: no data yet is NOT active", M.poolStatusBadge(null).tone === "neutral");
t.ok("status: verified -> Active", M.poolStatusBadge({ status: "verified" }).label.startsWith("Active"));
t.ok("status: emptied/not_found/invalid/error", M.poolStatusBadge({ status: "emptied" }).label === "Liquidity Removed" && /Not found/.test(M.poolStatusBadge({ status: "not_found" }).label) && /mismatch/.test(M.poolStatusBadge({ status: "invalid" }).label) && M.poolStatusBadge({ status: "error" }).label === "Unable to Verify");
t.ok("GMGN only on mainnet", M.gmgnUrl("MINT", "devnet") === null && M.gmgnUrl("MINT", "mainnet") === "https://gmgn.ai/sol/token/MINT");
t.ok("fmtAmount never prints NaN", M.fmtAmount(NaN) === "Unavailable");
process.exit(t.done("pool metrics") ? 1 : 0);
