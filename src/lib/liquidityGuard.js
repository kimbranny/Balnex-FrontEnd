// Cross-flow duplicate protection. Add Liquidity and Remove Liquidity each block a second
// transaction of their OWN kind while one may still land. This adds the missing link: a deposit and
// a withdrawal on the same pool must not overlap either, because each flow verifies its result by
// comparing the wallet's LP balance with a baseline, and the other transaction would move it too.
import { ADD_ATTEMPTS_EVENT, getUnresolvedAdd } from "./addLiquidity";
import { REMOVE_ATTEMPTS_EVENT, getUnresolvedRemove } from "./removeLiquidity";

export const LIQUIDITY_ATTEMPT_EVENTS = [ADD_ATTEMPTS_EVENT, REMOVE_ATTEMPTS_EVENT];

// The OTHER flow's unresolved attempt for this wallet + pool, as a message ("" = nothing blocks).
// `doing` is the flow about to start: "deposit" or "withdrawal".
export function otherFlowBlock(doing, wallet, poolId) {
  if (doing === "deposit") {
    return getUnresolvedRemove(wallet, poolId)
      ? "A withdrawal from this pool may still land. Recheck it in Remove Liquidity before adding, so the two transactions don't overlap."
      : "";
  }
  return getUnresolvedAdd(wallet, poolId)
    ? "A deposit into this pool may still land. Recheck it in Add Liquidity before withdrawing, so the two transactions don't overlap."
    : "";
}
