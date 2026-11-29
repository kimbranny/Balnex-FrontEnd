// Pure pool-dashboard math. Every number is derived from verified inputs; when an input is
// missing the function returns null so the UI shows "Unavailable" (never a fake value).

// reserves = { token, sol } in UI units (from the verified pool state).
export function currentPrices(reserves) {
  if (!reserves || !(reserves.token > 0) || !(reserves.sol > 0)) return null;
  return { solPerToken: reserves.sol / reserves.token, tokenPerSol: reserves.token / reserves.sol };
}

// initial = { token: number, sol: number } as originally deposited.
export function initialPrices(initial) {
  if (!initial || !(initial.token > 0) || !(initial.sol > 0)) return null;
  return { solPerToken: initial.sol / initial.token, tokenPerSol: initial.token / initial.sol };
}

export function lpShare(lpRaw, lpSupply) {
  const supply = BigInt(lpSupply ?? 0);
  if (supply <= 0n) return null;
  return Number(BigInt(lpRaw ?? 0)) / Number(supply);
}

// Estimated unrealized P/L in SOL for the connected wallet's LP position.
//   value now      = LP share x (SOL reserve + token reserve x pool price) = share x 2 x SOL reserve
//   value deposited = initial SOL + initial tokens x initial pool price   = 2 x initial SOL
// It is an estimate: both sides are valued at the POOL's own price (not an independent market
// price), and withdrawals made earlier are not subtracted, so it is only meaningful for a
// position that hasn't been partly withdrawn. USD is intentionally not computed here.
export function positionPnl({ reserves, lpRaw, lpSupply, initial }) {
  const share = lpShare(lpRaw, lpSupply);
  const now = currentPrices(reserves);
  const start = initialPrices(initial);
  if (share === null || share <= 0) return { available: false, reason: "No LP tokens in this wallet." };
  if (!now) return { available: false, reason: "The pool has no reserves to value." };
  if (!start) return { available: false, reason: "The original deposit amounts aren't recorded." };
  const valueNowSol = share * (reserves.sol + reserves.token * now.solPerToken);
  const valueStartSol = initial.sol + initial.token * start.solPerToken;
  const pnlSol = valueNowSol - valueStartSol;
  return { available: true, share, valueNowSol, valueStartSol, pnlSol, roiPercent: (pnlSol / valueStartSol) * 100 };
}

// Status badge from VERIFIED data only. A local record never makes a pool "Active".
export function poolStatusBadge(verified) {
  if (!verified) return { label: "Verifying on-chain…", tone: "neutral" };
  switch (verified.status) {
    case "verified":
      return { label: "Active · Verified", tone: "ok" };
    case "emptied":
      return { label: "Liquidity Removed", tone: "neutral" };
    case "not_found":
      return { label: "Not found on this network", tone: "warn" };
    case "invalid":
      return { label: "Pool mismatch", tone: "warn" };
    default:
      return { label: "Unable to Verify", tone: "warn" };
  }
}

export function gmgnUrl(mint, cluster) {
  return cluster === "mainnet" && mint ? `https://gmgn.ai/sol/token/${mint}` : null; // mainnet only
}

export const fmtAmount = (n, max = 6) => (Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: max }) : "Unavailable");

// ---- Pool creation preview ---------------------------------------------------------------------
// Estimates shown BEFORE creating a pool, from the two amounts the user typed. Constant-product
// maths, ignoring trading fees. Estimates only: nothing here reads the chain.
export const PROBE_BUY_SOL = 0.1;

export function createPoolPreview({ tokenAmount, solAmount, balanceUi }) {
  const t = Number(tokenAmount);
  const s = Number(solAmount);
  if (!(t > 0) || !(s > 0)) return null;
  // Price impact of a buy of PROBE_BUY_SOL against this starting pool: dx / (x + dx).
  const impactPct = (PROBE_BUY_SOL / (s + PROBE_BUY_SOL)) * 100;
  const warnings = [];
  if (balanceUi > 0 && t > balanceUi) warnings.push("You entered more tokens than your wallet holds.");
  if (balanceUi > 0 && t === balanceUi) warnings.push("This deposits ALL of your tokens; you'll hold none besides your LP tokens.");
  if (impactPct >= 10) {
    warnings.push(
      `Thin pool: a ${PROBE_BUY_SOL} SOL buy would move the price about ${impactPct.toFixed(1)}%. A larger SOL side makes the price steadier.`
    );
  }
  return {
    solPerToken: s / t,
    tokensPerSol: t / s,
    impactPct,
    shareOfBalancePct: balanceUi > 0 ? (t / balanceUi) * 100 : null,
    warnings,
  };
}
