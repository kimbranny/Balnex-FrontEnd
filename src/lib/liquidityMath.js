// Pure helpers for withdrawal amounts. Everything is BigInt on raw units (no float rounding
// on balances); floats are used only for display estimates.

// LP amount for a percentage of the user's verified on-chain LP balance (rounds down).
export function lpForPercent(lpRaw, percent) {
  const p = Number(percent);
  if (!Number.isInteger(p) || p <= 0 || p > 100) return 0n;
  return (BigInt(lpRaw) * BigInt(p)) / 100n;
}

// Share of the pool represented by `burn` LP tokens. 0 when supply is unknown/zero.
export function poolShare(burn, lpSupply) {
  const supply = BigInt(lpSupply);
  return supply > 0n ? Number(burn) / Number(supply) : 0;
}

// Estimated outputs from live reserves (UI units) for `burn` LP tokens.
export function estimateOutputs(reserves, burn, lpSupply) {
  const share = poolShare(burn, lpSupply);
  return { token: reserves.token * share, sol: reserves.sol * share, share };
}

// Minimum acceptable output after slippage (UI units): amount * (1 - slippage%).
export function minOutput(amount, slippagePercent) {
  const s = Number(slippagePercent);
  if (!(s >= 0 && s < 100)) return 0;
  return amount * (1 - s / 100);
}

// ---- Adding liquidity -------------------------------------------------------------------------
// Deposits must match the pool's CURRENT ratio. Given a token amount (UI units), the SOL side that
// goes in alongside it is tokenAmount * solReserve / tokenReserve. Display estimate only: Raydium
// computes the final amounts on-chain within the slippage tolerance.
export function requiredSolForToken(reserves, tokenAmount) {
  const t = Number(tokenAmount);
  if (!(reserves?.token > 0 && reserves?.sol > 0) || !(t > 0)) return 0;
  return (t * reserves.sol) / reserves.token;
}

// Share of the pool the depositor will own afterwards (deposit-only; ignores other owners' later moves).
export function shareAfterDeposit(reserves, tokenAmount) {
  const t = Number(tokenAmount);
  if (!(reserves?.token > 0) || !(t > 0)) return 0;
  return t / (reserves.token + t);
}

// Raw token amount for a percentage of the wallet's verified on-chain balance (rounds down).
export function rawForPercent(balanceRaw, percent) {
  const p = Number(percent);
  if (!Number.isInteger(p) || p <= 0 || p > 100) return 0n;
  return (BigInt(balanceRaw) * BigInt(p)) / 100n;
}

// Maximum SOL the user should expect to pay: required SOL plus slippage (UI units).
export function maxSolWithSlippage(requiredSol, slippagePercent) {
  const s = Number(slippagePercent);
  if (!(s >= 0 && s < 100) || !(requiredSol > 0)) return 0;
  return requiredSol * (1 + s / 100);
}

// Checks the wallet can cover the deposit plus a fee/rent buffer. Returns "" when fine.
export const FEE_BUFFER_SOL = 0.02;
export function addLiquidityProblem({ tokenRaw, tokenBalanceRaw, maxSol, solBalance }) {
  if (BigInt(tokenRaw) <= 0n) return "Enter how many tokens to add.";
  if (BigInt(tokenRaw) > BigInt(tokenBalanceRaw)) return "You don't hold that many tokens.";
  if (!(maxSol > 0)) return "The pool has no reserves to match, so liquidity can't be added here.";
  if (solBalance < maxSol + FEE_BUFFER_SOL) {
    return `You need about ${(maxSol + FEE_BUFFER_SOL).toFixed(4)} SOL (deposit plus fees and rent); you have ${solBalance.toFixed(4)}.`;
  }
  return "";
}
