// Remove-liquidity logic for Raydium CPMM pools. Dependency-free (no Solana/SDK imports) so every
// rule can be unit tested in Node with fake connections and fake storage.
//
//   - LP accounts:   only the wallet's ASSOCIATED LP token account is withdrawable (that is what the
//                    SDK withdraws from); LP held in other accounts is reported, never counted
//   - amounts:       exact BigInt math that mirrors the SDK/program (floor, then slippage floor)
//   - plan check:    decodes the REAL withdraw instruction from the built transaction and compares it
//                    with the preview before the wallet is asked to sign
//   - recovery:      an attempt record is written before the transaction is broadcast
//   - verification:  success only when the chain shows the LP balance actually dropped
//   - unlocking:     a launch unlocks only on a verified removal AND a verified zero LP balance
//
// Attempt status:
//   submitted  broadcast attempted / may have landed (`pending` = seen but not confirmed). (BLOCKS another withdrawal)
//   confirmed  landed, but the LP drop can't be seen yet.                                  (BLOCKS another withdrawal)
//   verified   landed and the LP balance dropped by at least the burned amount.            (done)
//   failed     landed with an on-chain error: nothing was withdrawn.                       (safe to retry)
//   expired    blockhash expired and the transaction never landed.                         (safe to retry)
import { CLUSTER } from "../config";
import { reportLock } from "./lifecycleClient";
import { base58Encode, isDefiniteSubmissionRejection, isUserRejection, withTimeout } from "./tokenCreation";

export const REMOVE_SLIPPAGE_OPTIONS = [0.5, 1, 3];
export const removeSlippageBps = (percent) => Math.round(Number(percent) * 100);

// Exact raw -> decimal text.
export function rawText(raw, decimals) {
  const value = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${value / base}.${fraction}` : (value / base).toString();
}

// ---------- LP accounts ----------
// accounts: [{ address, amountRaw }] — every token account the wallet holds for the LP mint.
// `ata` is the wallet's associated LP account address. Only its balance is withdrawable.
export function lpAccountView(accounts, ata) {
  let withdrawableRaw = 0n;
  let otherRaw = 0n;
  const other = [];
  for (const account of accounts || []) {
    const amount = BigInt(account.amountRaw);
    if (account.address === ata) {
      withdrawableRaw += amount;
    } else if (amount > 0n) {
      otherRaw += amount;
      other.push({ address: account.address, amountRaw: amount });
    }
  }
  return { ata, withdrawableRaw, otherRaw, other, totalRaw: withdrawableRaw + otherRaw };
}

// LP to burn for a percentage of the WITHDRAWABLE balance; never more than it.
export function burnForPercent(withdrawableRaw, percent) {
  const p = Number(percent);
  if (!Number.isInteger(p) || p <= 0 || p > 100) return 0n;
  const available = BigInt(withdrawableRaw);
  const burn = (available * BigInt(p)) / 100n;
  return burn > available ? available : burn;
}

// ---------- amounts (mirror the SDK: floor(lp * reserve / supply), then floor(x * (1 - slippage))) ----------
export function computeWithdraw({ baseReserve, quoteReserve, lpSupply, burnRaw, bps }) {
  const supply = BigInt(lpSupply);
  const burn = BigInt(burnRaw);
  if (supply <= 0n) return { ok: false, error: "This pool has no LP supply." };
  if (burn <= 0n) return { ok: false, error: "Choose an amount to remove." };
  if (burn > supply) return { ok: false, error: "That is more LP than the pool has issued." };
  const keep = 10000n - BigInt(bps);
  const estA = (burn * BigInt(baseReserve)) / supply;
  const estB = (burn * BigInt(quoteReserve)) / supply;
  return {
    ok: true,
    burnRaw: burn,
    estARaw: estA,
    estBRaw: estB,
    minARaw: (estA * keep) / 10000n,
    minBRaw: (estB * keep) / 10000n,
    bps: Number(bps),
  };
}

// ---------- the built transaction vs the preview ----------
// CPMM `withdraw` instruction: 8-byte discriminator, then u64 lpAmount, u64 minA, u64 minB.
const WITHDRAW_DISCRIMINATOR = [183, 18, 70, 156, 148, 109, 161, 34];

export function decodeWithdrawArgs(message, programId) {
  const keys = message?.staticAccountKeys || [];
  for (const ix of message?.compiledInstructions || []) {
    const key = keys[ix.programIdIndex];
    if (!key || key.toBase58() !== programId) continue;
    const data = ix.data;
    if (!data || data.length !== 32) continue;
    if (!WITHDRAW_DISCRIMINATOR.every((byte, i) => data[i] === byte)) continue;
    const u64 = (slot) => {
      let value = 0n;
      for (let i = 7; i >= 0; i -= 1) value = (value << 8n) | BigInt(data[8 + slot * 8 + i]);
      return value;
    };
    return { lpAmount: u64(0), minA: u64(1), minB: u64(2) };
  }
  return null;
}

// Problems (empty = the transaction does exactly what the preview says).
export function checkWithdrawAgainstTransaction(tx, programId, plan) {
  // V0 transactions carry their message; a legacy Transaction (no lookup tables) compiles to the same fields.
  let message = tx?.message;
  if (!message && typeof tx?.compileMessage === "function") {
    try {
      message = tx.compileMessage();
    } catch {
      message = null;
    }
  }
  if (!message || !message.compiledInstructions) {
    return ["The transaction isn't in a format BALNEX can check against the preview, so it won't be sent."];
  }
  const args = decodeWithdrawArgs(message, programId);
  if (!args) return ["The transaction doesn't contain the expected Raydium withdraw instruction."];
  const problems = [];
  if (args.lpAmount !== BigInt(plan.burnRaw)) problems.push(`The transaction burns ${args.lpAmount} LP units, not the ${plan.burnRaw} shown in the preview.`);
  if (args.minA !== BigInt(plan.minARaw)) problems.push("The minimum for the first pool token doesn't match the preview.");
  if (args.minB !== BigInt(plan.minBRaw)) problems.push("The minimum for the second pool token doesn't match the preview.");
  return problems;
}

// ---------- attempt records ----------
const RM_KEY = `balnex:liquidity-removes:v1:${CLUSTER}`;
const RM_EVENT = "balnex:liquidity-removes-changed";
export const REMOVE_ATTEMPTS_EVENT = RM_EVENT;
export const REMOVE_UNRESOLVED = ["submitted", "confirmed"];
export const isUnresolvedRemove = (attempt) => REMOVE_UNRESOLVED.includes(attempt?.status);

function readRemoves() {
  try {
    const list = JSON.parse(localStorage.getItem(RM_KEY) || "[]");
    return Array.isArray(list) ? list.filter((r) => r && r.poolId && r.wallet && r.cluster === CLUSTER) : [];
  } catch {
    return [];
  }
}

function writeRemoves(list) {
  try {
    localStorage.setItem(RM_KEY, JSON.stringify(list));
  } catch {
    // Without storage the record can't survive a refresh; the chain stays the source of truth.
  }
  try {
    window.dispatchEvent(new Event(RM_EVENT));
  } catch {
    // No window (tests).
  }
}

export const getRemoveAttempts = (wallet) => readRemoves().filter((r) => r.wallet === wallet).sort((a, b) => b.createdAt - a.createdAt);
export const getUnresolvedRemove = (wallet, poolId) => getRemoveAttempts(wallet).find((r) => r.poolId === poolId && isUnresolvedRemove(r)) || null;
export const getRemoveAttemptToShow = (wallet, poolId) => {
  const mine = getRemoveAttempts(wallet).filter((r) => r.poolId === poolId);
  return mine.find(isUnresolvedRemove) || mine[0] || null;
};

export function saveRemoveAttempt(attempt) {
  // The recovery record is saved FIRST; only then is the lock told (it can never prevent the record from existing).
  writeRemoves([attempt, ...readRemoves().filter((r) => !(r.wallet === attempt.wallet && r.poolId === attempt.poolId))]);
  // Global lock: REMOVAL_PENDING (a pending transaction, never success). Best effort; the server verifies the outcome itself.
  try {
    if (attempt?.signature) reportLock("removalPending", { wallet: attempt.wallet, mint: attempt.mint, signature: attempt.signature, lastValidBlockHeight: attempt.lastValidBlockHeight ?? null });
  } catch {
    // Reporting is best effort.
  }
}

export function updateRemoveAttempt(wallet, poolId, patch) {
  writeRemoves(readRemoves().map((r) => (r.wallet === wallet && r.poolId === poolId ? { ...r, ...patch, updatedAt: Date.now() } : r)));
}

export function removeRemoveAttempt(wallet, poolId) {
  writeRemoves(readRemoves().filter((r) => !(r.wallet === wallet && r.poolId === poolId)));
}

// Amounts are strings (BigInt isn't JSON-safe). Public data only; never keys.
export function buildRemoveAttempt({ wallet, poolId, mint, lpMint, lpAccount, signature, blockhash, lastValidBlockHeight, plan, labels, lpBefore, percent, slippage, now = Date.now() }) {
  return {
    wallet,
    poolId,
    mint: mint || null,
    cluster: CLUSTER,
    lpMint,
    lpAccount,
    signature,
    blockhash: blockhash || null,
    lastValidBlockHeight: Number.isSafeInteger(lastValidBlockHeight) ? lastValidBlockHeight : null,
    status: "submitted",
    percent: percent ?? null,
    slippage,
    burnRaw: String(plan.burnRaw),
    estARaw: String(plan.estARaw),
    estBRaw: String(plan.estBRaw),
    minARaw: String(plan.minARaw),
    minBRaw: String(plan.minBRaw),
    lpBefore: String(lpBefore),
    labels: labels || null,
    createdAt: now,
  };
}

// ---------- verification ----------
// Did the associated LP balance drop by at least what was burned? (all raw)
export function evaluateRemove(lpBefore, lpAfter, burnRaw) {
  const dropped = BigInt(lpBefore) - BigInt(lpAfter);
  return dropped >= BigInt(burnRaw) && BigInt(burnRaw) > 0n ? { state: "ok", dropped } : { state: "not_visible", dropped };
}

// Asks the chain what happened to a withdrawal. `readLpRaw()` returns the wallet's CURRENT raw balance
// of its associated LP account. Lookup errors propagate: an unreachable RPC never becomes "failed".
// -> { status: submitted | confirmed | verified | failed | expired, pending?, lpAfter?, message }
export async function resolveRemoveAttempt(connection, attempt, { readLpRaw, timeoutMs = 10000 } = {}) {
  const { value } = await withTimeout(
    connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true }),
    timeoutMs,
    "status lookup"
  );
  const status = value?.[0];

  if (status?.err) {
    return { status: "failed", message: "The transaction landed but failed on-chain. Nothing was withdrawn." };
  }
  if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
    const lpAfter = await withTimeout(readLpRaw(), timeoutMs, "LP balance lookup");
    const result = evaluateRemove(attempt.lpBefore, lpAfter, attempt.burnRaw);
    if (result.state === "ok") {
      return { status: "verified", lpAfter, message: "Confirmed on-chain and your LP balance dropped by the withdrawn amount." };
    }
    return { status: "confirmed", lpAfter, message: "The transaction is confirmed, but the drop in your LP balance isn't visible yet. Use Recheck in a moment." };
  }
  if (status) {
    return { status: "submitted", pending: true, message: "The transaction was seen by the network but isn't confirmed yet. Recheck in a moment; don't withdraw again." };
  }

  let valid = null;
  if (attempt.blockhash) {
    valid = await withTimeout(connection.isBlockhashValid(attempt.blockhash, { commitment: "confirmed" }), timeoutMs, "blockhash check")
      .then((r) => r.value)
      .catch(() => null);
  }
  if (valid === false) {
    return { status: "expired", message: "The transaction expired before it landed. Nothing was withdrawn, so it's safe to try again." };
  }
  return { status: "submitted", pending: false, message: "The transaction hasn't been found on-chain yet and may still land. Don't withdraw again; recheck in a moment." };
}

// ---------- launch unlocking ----------
// A launch unlocks only when (a) a withdrawal for this pool was VERIFIED on-chain and burned the whole
// withdrawable balance, and (b) the wallet's
// total LP balance (every account) is independently read as zero. Partial withdrawals, unverified
// attempts and an LP balance that can't be read never unlock. Reserves are irrelevant.
export function canUnlockLaunch({ attempt, verifiedStatus, totalLpRaw }) {
  if (!attempt || attempt.status !== "verified") return false;
  if (verifiedStatus !== "verified" && verifiedStatus !== "emptied") return false;
  if (totalLpRaw === undefined || totalLpRaw === null) return false;
  // The verified withdrawal must itself have burned the whole withdrawable balance. Otherwise a partial
  // withdrawal followed by moving the remaining LP elsewhere would read as "zero LP" and unlock a
  // launch although liquidity was never removed. (Records without the fields never unlock.)
  if (attempt.burnRaw === undefined || attempt.lpBefore === undefined) return false;
  if (BigInt(attempt.burnRaw) < BigInt(attempt.lpBefore)) return false;
  return BigInt(totalLpRaw) === 0n;
}

// ---------- error classification (withdrawal wording) ----------
// kind: rejected | signing_failed | rpc_before_submission | submission_uncertain | failed_onchain |
//       expired | confirmation_timeout | verification | unknown
export function classifyRemoveError(err) {
  const stage = err?.stage || "unknown";
  const d = err?.details || {};
  const message = err?.message || "Unknown error.";

  if (stage === "signing") {
    if (d.staleAfterSigning) {
      return { kind: "rpc_before_submission", submittedUnknown: false, title: "The transaction expired while Phantom was open", body: `${message} Nothing was withdrawn.` };
    }
    if (isUserRejection(d.cause)) {
      return { kind: "rejected", submittedUnknown: false, title: "You cancelled the request", body: "You declined the approval in Phantom. Nothing was withdrawn." };
    }
    return { kind: "signing_failed", submittedUnknown: false, title: "Wallet signing failed", body: `${message} Nothing was withdrawn.` };
  }
  if (stage === "prepare") {
    return {
      kind: "rpc_before_submission",
      submittedUnknown: false,
      title: d.staleBlockhash ? "The transaction expired before signing" : "Couldn't prepare the withdrawal",
      body: `${message}${/nothing was (sent|withdrawn)/i.test(message) ? "" : " Nothing was sent."}`,
    };
  }
  if (stage === "simulation") {
    return { kind: "rpc_before_submission", submittedUnknown: false, title: "The check run before sending failed", body: `${message} Nothing was sent.` };
  }
  if (stage === "submission") {
    if (isDefiniteSubmissionRejection(d.cause)) {
      return { kind: "rpc_before_submission", submittedUnknown: false, title: "The RPC rejected the transaction", body: `${message} It was not accepted, so nothing was withdrawn.` };
    }
    return {
      kind: "submission_uncertain",
      submittedUnknown: true,
      title: "The result is uncertain",
      body: "Sending the transaction didn't get a clear answer from the RPC. It may or may not have been received. Don't withdraw again until it's rechecked.",
    };
  }
  if (stage === "confirmation") {
    if (d.landed === "failed") {
      return { kind: "failed_onchain", submittedUnknown: false, title: "The withdrawal failed on-chain", body: `${message} Nothing was withdrawn.` };
    }
    if (/expired/i.test(message)) {
      return { kind: "expired", submittedUnknown: true, title: "The withdrawal may have expired", body: "Its blockhash expired before a confirmation was seen. Recheck to confirm that nothing was withdrawn before trying again." };
    }
    return { kind: "confirmation_timeout", submittedUnknown: true, title: "Confirmation is taking longer than expected", body: "The withdrawal was submitted but isn't confirmed yet. It may still land. Don't withdraw again; recheck its status." };
  }
  if (stage === "verification") {
    return { kind: "verification", submittedUnknown: true, title: "Couldn't verify the withdrawal", body: message };
  }
  return { kind: "unknown", submittedUnknown: d.submitted !== false, title: "Unknown outcome", body: `${message} If you approved the request in Phantom, recheck before trying again.` };
}

function removeError(info, extra = {}) {
  return Object.assign(new Error(`${info.title}. ${info.body}`), { details: { preformatted: true }, kind: info.kind, ...extra });
}

// ---------- orchestration ----------
// Signs, submits, confirms and verifies a withdrawal, keeping a recovery record from before the
// broadcast. `signSendConfirm` is the shared runner from ./txRunner (injected so this module stays
// dependency-free). Resolves { signature, lpAfter } ONLY when the LP balance is seen to drop. Every
// other outcome throws an error whose message is ready to show and whose `kind` says what happened;
// uncertain outcomes are never reported as definite failures.
export async function submitAndVerifyRemove({
  connection,
  transaction,
  signTransaction,
  sendTransaction,
  signSendConfirm,
  method = "sign",
  onStage,
  attemptFields,
  blockhash,
  readLpRaw,
  timeoutMs = 10000,
}) {
  const { wallet, poolId } = attemptFields;
  let signedTransaction = null;
  let attemptSaved = false;

  const record = (signature) => {
    try {
      // The blockhash the SIGNED transaction actually carries (it may have been refreshed right before signing).
      saveRemoveAttempt(buildRemoveAttempt({ ...attemptFields, signature, blockhash: transaction?.recentBlockhash || blockhash, lastValidBlockHeight: transaction?.lastValidBlockHeight }));
      attemptSaved = true;
    } catch (err) {
      console.warn("Couldn't save the withdrawal recovery record:", err);
    }
  };

  let signature;
  try {
    ({ signature } = await signSendConfirm({
      connection,
      transaction,
      method,
      sendTransaction,
      signTransaction: async (tx) => {
        signedTransaction = await signTransaction(tx);
        return signedTransaction;
      },
      onStage: (stage) => {
        // The signature is known as soon as the wallet has signed: save it before broadcasting.
        // A web3.js legacy Transaction keeps { publicKey, signature } pairs; a versioned one keeps raw bytes.
        const first = signedTransaction?.signatures?.[0];
        const sigBytes = first?.signature ?? first;
        if (stage === "submitting" && sigBytes && sigBytes.length === 64 && Array.from(sigBytes).some((b) => b !== 0)) {
          try {
            record(base58Encode(sigBytes));
          } catch {
            // Falls back to the authoritative onSubmitted record below.
          }
        }
        onStage?.(stage);
      },
      onSubmitted: (sig) => record(sig),
    }));
  } catch (runErr) {
    const info = classifyRemoveError(runErr);
    const sig = runErr?.details?.signature;
    if (attemptSaved) {
      if (info.kind === "rpc_before_submission") {
        removeRemoveAttempt(wallet, poolId); // the RPC refused it: it was never broadcast
      } else if (info.kind === "failed_onchain") {
        updateRemoveAttempt(wallet, poolId, { status: "failed", ...(sig ? { signature: sig } : {}) });
      } else {
        const saved = getUnresolvedRemove(wallet, poolId);
        if (saved) {
          try {
            const settled = await resolveRemoveAttempt(connection, saved, { readLpRaw, timeoutMs });
            updateRemoveAttempt(wallet, poolId, { status: settled.status, pending: Boolean(settled.pending) });
          } catch (lookupErr) {
            console.warn("Couldn't settle the withdrawal attempt yet:", lookupErr);
          }
        }
      }
    } else if (sig && info.submittedUnknown) {
      record(sig);
    }
    throw removeError(info, { cause: runErr, signature: sig || null });
  }

  let settled;
  try {
    const saved = getUnresolvedRemove(wallet, poolId) || buildRemoveAttempt({ ...attemptFields, signature, blockhash, lastValidBlockHeight: transaction?.lastValidBlockHeight });
    settled = await resolveRemoveAttempt(connection, { ...saved, signature }, { readLpRaw, timeoutMs });
  } catch (err) {
    console.warn("Withdrawal verification unavailable:", err);
    settled = { status: "confirmed" };
  }

  if (settled.status !== "verified") {
    updateRemoveAttempt(wallet, poolId, { status: "confirmed", pending: false });
    throw removeError(
      {
        kind: "unverified",
        title: "Confirmed, but not verified yet",
        body: "The transaction is confirmed, but the drop in your LP balance couldn't be seen yet. Use Recheck below, and don't withdraw again.",
      },
      { signature }
    );
  }

  updateRemoveAttempt(wallet, poolId, { status: "verified", pending: false });
  return { signature, lpAfter: settled.lpAfter };
}
