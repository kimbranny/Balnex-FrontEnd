// Add-liquidity logic for Raydium CPMM pools. Dependency-free (no Solana/SDK imports) so every rule
// can be unit tested in Node with fake connections and fake storage.
//
//   - amounts:       parsing and the pool-ratio math, in BigInt raw units (no float rounding)
//   - validation:    balances, fee/SOL reserve
//   - plan check:    decodes the REAL deposit instruction from the built transaction and compares it
//                    with the numbers the user was shown, before the wallet is asked to sign
//   - recovery:      an attempt record is written before the transaction is broadcast
//   - verification:  asks the chain what happened (never concludes failure from a lookup error)
//
// Attempt status:
//   submitted  broadcast attempted / may have landed. Outcome unknown.        (BLOCKS a new add to that pool)
//   confirmed  landed, but the LP tokens aren't visible yet.                  (BLOCKS a new add to that pool)
//   verified   landed and the wallet's LP balance went up.                    (done)
//   failed     landed with an on-chain error: nothing was added.              (safe to retry)
//   expired    blockhash expired and the transaction never landed.            (safe to retry)
import { CLUSTER } from "../config";
import { reportLock } from "./lifecycleClient";
import { base58Encode, isDefiniteSubmissionRejection, isUserRejection, withTimeout } from "./tokenCreation";

// SOL kept back for network fees, the LP token account rent (if the wallet has none yet) and the
// temporary wrapped-SOL account the SDK opens and closes. Deliberately a little generous.
export const ADD_RESERVE_LAMPORTS = 10_000_000n;
export const ADD_SLIPPAGE_OPTIONS = [0.5, 1, 3];
export const addSlippageBps = (percent) => Math.round(Number(percent) * 100);

const shortAddr = (value) => (value && value.length > 10 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value || "");

// Exact raw -> decimal text (same output as utils.fromRawUnits).
export function rawToText(raw, decimals) {
  const value = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${value / base}.${fraction}` : (value / base).toString();
}

// ---------- amount input ----------
// -> { ok: true, raw } | { ok: false, kind: "empty" | "invalid" | "negative" | "decimals" | "zero", error }
export function parseAmount(text, decimals) {
  const value = String(text ?? "").trim();
  if (value === "") return { ok: false, kind: "empty", error: "" };
  if (value.startsWith("-")) return { ok: false, kind: "negative", error: "The amount can't be negative." };
  if (!/^\d*\.?\d*$/.test(value) || value === ".") return { ok: false, kind: "invalid", error: "Enter a valid number." };
  const [whole = "0", fraction = ""] = value.split(".");
  if (fraction.length > decimals) {
    return { ok: false, kind: "decimals", error: `This token supports at most ${decimals} decimal places.` };
  }
  const raw = BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  if (raw <= 0n) return { ok: false, kind: "zero", error: "The amount must be greater than zero." };
  return { ok: true, raw };
}

// ---------- pool sides ----------
export function poolSides(poolInfo, wsolMint) {
  const side = (mint) => ({
    mint: mint.address,
    decimals: mint.decimals,
    symbol: mint.symbol || "",
    programId: mint.programId,
    isSol: mint.address === wsolMint,
    hasTransferFee: Boolean(mint.extensions?.feeConfig),
  });
  return { A: side(poolInfo.mintA), B: side(poolInfo.mintB) };
}

export const sideLabel = (side) => (side.isSol ? "SOL" : side.symbol || shortAddr(side.mint));

// ---------- pool ratio math (BigInt, mirrors the program: LP rounds down, the other side rounds up) ----------
// reserves/lpSupply are raw values read from the pool account. `baseIn` = the typed amount is token A.
export function computePair({ reserveA, reserveB, lpSupply, inputRaw, baseIn }) {
  const supply = BigInt(lpSupply);
  const reserveIn = BigInt(baseIn ? reserveA : reserveB);
  const reserveOut = BigInt(baseIn ? reserveB : reserveA);
  const input = BigInt(inputRaw);
  if (supply <= 0n || reserveIn <= 0n || reserveOut <= 0n) {
    return { ok: false, error: "This pool has no liquidity to add to." };
  }
  if (input <= 0n) return { ok: false, error: "The amount must be greater than zero." };
  const lpRaw = (input * supply) / reserveIn;
  if (lpRaw <= 0n) return { ok: false, error: "This amount is too small to mint any LP tokens." };
  const product = lpRaw * reserveOut;
  const otherRaw = product / supply + (product % supply === 0n ? 0n : 1n);
  return { ok: true, inputRaw: input, otherRaw, lpRaw };
}

// Slippage ceiling for a token amount: amount * (1 + bps/10000), rounded up.
export function withCap(amount, bps) {
  const value = BigInt(amount);
  const numerator = value * (10000n + BigInt(bps));
  return numerator / 10000n + (numerator % 10000n === 0n ? 0n : 1n);
}

// The share of the pool the wallet would hold, in percent, after the add (0 when unknown).
export function shareAfter(lpBalance, lpAdded, lpSupply) {
  const total = BigInt(lpSupply) + BigInt(lpAdded);
  return total > 0n ? (Number(BigInt(lpBalance) + BigInt(lpAdded)) / Number(total)) * 100 : 0;
}

// ---------- validation ----------
// balances: { sol: bigint (lamports), tokens: { [mint]: bigint } }
// Needs, per side: the amount itself, plus (for SOL) the reserve for fees/rent. SOL on the OTHER
// side is wrapped up to its slippage ceiling, so the ceiling is what has to be available.
export function validateAdd({ sides, baseIn, inputRaw, otherRaw, capInRaw, capOtherRaw, balances, reserve = ADD_RESERVE_LAMPORTS }) {
  const problems = [];
  const inSide = baseIn ? sides.A : sides.B;
  const outSide = baseIn ? sides.B : sides.A;
  const sol = BigInt(balances?.sol ?? 0n);

  const check = (side, amount, ceiling) => {
    if (side.isSol && !(BigInt(amount ?? 0n) > 0n)) {
      // A SOL side with no (or zero) amount is never executable, whichever side the user typed.
      problems.push({ side: "sol", kind: "missing_sol_amount", message: "The SOL amount must be greater than zero." });
      return;
    }
    if (side.isSol) {
      const need = BigInt(ceiling) + reserve;
      if (sol < need) {
        problems.push({
          side: "sol",
          kind: "insufficient_sol",
          message: `Not enough SOL: you have ${rawToText(sol, 9)} SOL and this needs ${rawToText(need, 9)} SOL (${rawToText(ceiling, 9)} to deposit plus ${rawToText(reserve, 9)} kept for fees and account rent).`,
        });
      }
      return;
    }
    const have = BigInt(balances?.tokens?.[side.mint] ?? 0n);
    if (have < BigInt(amount)) {
      problems.push({
        side: side.mint,
        kind: "insufficient_token",
        message: `Not enough ${sideLabel(side)}: you have ${rawToText(have, side.decimals)} and this needs ${rawToText(amount, side.decimals)}.`,
      });
    }
  };
  check(inSide, inputRaw, capInRaw);
  check(outSide, otherRaw, capOtherRaw);

  // Pools with no SOL side still need SOL for fees.
  if (!sides.A.isSol && !sides.B.isSol && sol < reserve) {
    problems.push({
      side: "sol",
      kind: "insufficient_fee",
      message: `Keep at least ${rawToText(reserve, 9)} SOL in your wallet for network fees. You have ${rawToText(sol, 9)} SOL.`,
    });
  }
  return { ok: problems.length === 0, problems };
}

// Largest first-token amount the wallet can deposit while still covering the other side and the reserve.
// `pool` = { reserveA, reserveB, lpSupply }. Returns 0n when nothing can be deposited.
export function maxInputRaw({ pool, sides, baseIn, balances, bps, reserve = ADD_RESERVE_LAMPORTS }) {
  const inSide = baseIn ? sides.A : sides.B;
  const outSide = baseIn ? sides.B : sides.A;
  const sol = BigInt(balances?.sol ?? 0n);
  const limitOf = (side) => (side.isSol ? (sol > reserve ? sol - reserve : 0n) : BigInt(balances?.tokens?.[side.mint] ?? 0n));
  let max = limitOf(inSide);
  if (inSide.isSol) max = (max * 10000n) / (10000n + BigInt(bps));
  const reserveIn = BigInt(baseIn ? pool.reserveA : pool.reserveB);
  const reserveOut = BigInt(baseIn ? pool.reserveB : pool.reserveA);
  if (reserveIn <= 0n || reserveOut <= 0n) return 0n;
  let outLimit = limitOf(outSide);
  if (outSide.isSol) outLimit = (outLimit * 10000n) / (10000n + BigInt(bps));
  const fromOut = (outLimit * reserveIn) / reserveOut; // other-side balance bounds the input too
  if (fromOut < max) max = fromOut;
  return max > 0n ? max : 0n;
}

// ---------- the built transaction vs the preview ----------
// CPMM `deposit` instruction: 8-byte discriminator, then u64 lpAmount, u64 maxA, u64 maxB.
const DEPOSIT_DISCRIMINATOR = [242, 35, 198, 137, 82, 225, 242, 182];

export function decodeDepositArgs(message, programId) {
  const keys = message?.staticAccountKeys || [];
  for (const ix of message?.compiledInstructions || []) {
    const key = keys[ix.programIdIndex];
    if (!key || key.toBase58() !== programId) continue;
    const data = ix.data;
    if (!data || data.length !== 32) continue;
    if (!DEPOSIT_DISCRIMINATOR.every((byte, i) => data[i] === byte)) continue;
    const u64 = (slot) => {
      let value = 0n;
      for (let i = 7; i >= 0; i -= 1) value = (value << 8n) | BigInt(data[8 + slot * 8 + i]);
      return value;
    };
    return { lpAmount: u64(0), maxA: u64(1), maxB: u64(2) };
  }
  return null;
}

// Problems (empty = the transaction does exactly what the preview says).
export function checkPlanAgainstTransaction(tx, programId, plan) {
  const message = tx?.message;
  if (!message || !message.compiledInstructions) {
    return ["The transaction isn't in a format BALNEX can check against the preview, so it won't be sent."];
  }
  const args = decodeDepositArgs(message, programId);
  if (!args) return ["The transaction doesn't contain the expected Raydium deposit instruction."];
  const expectedA = plan.baseIn ? plan.capInRaw : plan.capOtherRaw;
  const expectedB = plan.baseIn ? plan.capOtherRaw : plan.capInRaw;
  const problems = [];
  if (args.lpAmount !== plan.lpRaw) problems.push(`The transaction mints ${args.lpAmount} LP units, not the ${plan.lpRaw} shown in the preview.`);
  if (args.maxA !== BigInt(expectedA)) problems.push("The maximum for the first pool token doesn't match the preview.");
  if (args.maxB !== BigInt(expectedB)) problems.push("The maximum for the second pool token doesn't match the preview.");
  return problems;
}

// ---------- attempt records ----------
const ADD_KEY = `balnex:liquidity-adds:v1:${CLUSTER}`;
const ADD_EVENT = "balnex:liquidity-adds-changed";
export const ADD_ATTEMPTS_EVENT = ADD_EVENT;
export const ADD_UNRESOLVED = ["submitted", "confirmed"];
export const isUnresolvedAdd = (attempt) => ADD_UNRESOLVED.includes(attempt?.status);

function readAdds() {
  try {
    const list = JSON.parse(localStorage.getItem(ADD_KEY) || "[]");
    return Array.isArray(list) ? list.filter((r) => r && r.poolId && r.wallet && r.cluster === CLUSTER) : [];
  } catch {
    return [];
  }
}

function writeAdds(list) {
  try {
    localStorage.setItem(ADD_KEY, JSON.stringify(list));
  } catch {
    // Without storage the record can't survive a refresh; the chain stays the source of truth.
  }
  try {
    window.dispatchEvent(new Event(ADD_EVENT));
  } catch {
    // No window (tests).
  }
}

export const getAddAttempts = (wallet) => readAdds().filter((r) => r.wallet === wallet).sort((a, b) => b.createdAt - a.createdAt);
export const getUnresolvedAdd = (wallet, poolId) => getAddAttempts(wallet).find((r) => r.poolId === poolId && isUnresolvedAdd(r)) || null;
// What the UI shows for a pool: an unresolved attempt first, then the most recent one.
export const getAddAttemptToShow = (wallet, poolId) => {
  const mine = getAddAttempts(wallet).filter((r) => r.poolId === poolId);
  return mine.find(isUnresolvedAdd) || mine[0] || null;
};

export function saveAddAttempt(attempt) {
  // The recovery record is saved FIRST; only then is the lock told (it can never prevent the record from existing).
  writeAdds([attempt, ...readAdds().filter((r) => !(r.wallet === attempt.wallet && r.poolId === attempt.poolId))]);
  // Global lock: ADD_LIQUIDITY_PENDING (a pending transaction, never success). Best effort and queued; never delays the send.
  try {
    if (attempt?.signature && attempt.mint) reportLock("addPending", { wallet: attempt.wallet, mint: attempt.mint, signature: attempt.signature, lastValidBlockHeight: attempt.lastValidBlockHeight ?? null });
  } catch {
    // Reporting is best effort.
  }
}

export function updateAddAttempt(wallet, poolId, patch) {
  writeAdds(readAdds().map((r) => (r.wallet === wallet && r.poolId === poolId ? { ...r, ...patch, updatedAt: Date.now() } : r)));
}

export function removeAddAttempt(wallet, poolId) {
  writeAdds(readAdds().filter((r) => !(r.wallet === wallet && r.poolId === poolId)));
}

// Amounts are stored as strings (BigInt isn't JSON-safe). Only public data; never keys.
export function buildAddAttempt({ wallet, poolId, mint, lpMint, signature, blockhash, lastValidBlockHeight, plan, labels, lpBefore, slippage, now = Date.now() }) {
  return {
    wallet,
    poolId,
    cluster: CLUSTER,
    lpMint,
    signature,
    mint: mint || null,
    blockhash: blockhash || null,
    lastValidBlockHeight: Number.isSafeInteger(lastValidBlockHeight) ? lastValidBlockHeight : null,
    status: "submitted",
    baseIn: plan.baseIn,
    inputRaw: String(plan.inputRaw),
    otherRaw: String(plan.otherRaw),
    capInRaw: String(plan.capInRaw),
    capOtherRaw: String(plan.capOtherRaw),
    lpRaw: String(plan.lpRaw),
    lpBefore: String(lpBefore),
    slippage,
    labels: labels || null,
    createdAt: now,
  };
}

// ---------- verification ----------
// Did the wallet's LP balance go up? (`lpAfter`/`lpBefore` are raw.)
export function evaluateAdd(lpBefore, lpAfter) {
  const before = BigInt(lpBefore);
  const after = BigInt(lpAfter);
  return after > before ? { state: "ok", received: after - before } : { state: "not_visible" };
}

// Asks the chain what happened to an add-liquidity transaction. `readLpRaw()` returns the wallet's
// current raw LP balance. Lookup errors propagate: an unreachable RPC never turns into "failed".
// -> { status: submitted | confirmed | verified | failed | expired, received?, message }
export async function resolveAddAttempt(connection, attempt, { readLpRaw, timeoutMs = 10000 } = {}) {
  const { value } = await withTimeout(
    connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true }),
    timeoutMs,
    "status lookup"
  );
  const status = value?.[0];

  if (status?.err) {
    return { status: "failed", message: "The transaction landed but failed on-chain. Nothing was added." };
  }
  if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
    const lpAfter = await withTimeout(readLpRaw(), timeoutMs, "LP balance lookup");
    const result = evaluateAdd(attempt.lpBefore, lpAfter);
    if (result.state === "ok") {
      return { status: "verified", received: result.received, lpAfter, message: "Confirmed on-chain and your LP balance increased." };
    }
    return {
      status: "confirmed",
      message: "The transaction is confirmed, but your new LP tokens aren't visible yet. Use Recheck in a moment.",
    };
  }

  let valid = null;
  if (!status && attempt.blockhash) {
    valid = await withTimeout(connection.isBlockhashValid(attempt.blockhash, { commitment: "confirmed" }), timeoutMs, "blockhash check")
      .then((r) => r.value)
      .catch(() => null);
  }
  if (!status && valid === false) {
    return { status: "expired", message: "The transaction expired before it landed. Nothing was added, so it's safe to try again." };
  }
  return { status: "submitted", message: "The transaction hasn't been found on-chain yet and may still land. Don't add again; recheck in a moment." };
}

// ---------- error classification ----------
// kind: rejected | signing_failed | rpc_before_submission | submission_uncertain | failed_onchain |
//       expired | confirmation_timeout | verification | unknown
export function classifyAddError(err) {
  const stage = err?.stage || "unknown";
  const d = err?.details || {};
  const message = err?.message || "Unknown error.";

  if (stage === "signing") {
    if (isUserRejection(d.cause)) {
      return { kind: "rejected", submittedUnknown: false, title: "You cancelled the request", body: "You declined the approval in Phantom. Nothing was sent." };
    }
    return { kind: "signing_failed", submittedUnknown: false, title: "Wallet signing failed", body: `${message} Nothing was sent.` };
  }
  if (stage === "prepare") {
    return {
      kind: "rpc_before_submission",
      submittedUnknown: false,
      title: d.staleBlockhash ? "The transaction expired before signing" : "Couldn't prepare the transaction",
      body: `${message}${/nothing was sent/i.test(message) ? "" : " Nothing was sent."}`,
    };
  }
  if (stage === "simulation") {
    return { kind: "rpc_before_submission", submittedUnknown: false, title: "The check run before sending failed", body: `${message} Nothing was sent.` };
  }
  if (stage === "submission") {
    if (isDefiniteSubmissionRejection(d.cause)) {
      return { kind: "rpc_before_submission", submittedUnknown: false, title: "The RPC rejected the transaction", body: `${message} It was not accepted, so no liquidity was added.` };
    }
    return {
      kind: "submission_uncertain",
      submittedUnknown: true,
      title: "The result is uncertain",
      body: "Sending the transaction didn't get a clear answer from the RPC. It may or may not have been received. Don't add again until it's rechecked.",
    };
  }
  if (stage === "confirmation") {
    if (d.landed === "failed") {
      return { kind: "failed_onchain", submittedUnknown: false, title: "The transaction failed on-chain", body: `${message} No liquidity was added.` };
    }
    if (/expired/i.test(message)) {
      return { kind: "expired", submittedUnknown: true, title: "The transaction may have expired", body: "Its blockhash expired before a confirmation was seen. Recheck to confirm that nothing was added before trying again." };
    }
    return { kind: "confirmation_timeout", submittedUnknown: true, title: "Confirmation is taking longer than expected", body: "The transaction was submitted but isn't confirmed yet. It may still land. Don't add again; recheck its status." };
  }
  if (stage === "verification") {
    return { kind: "verification", submittedUnknown: true, title: "Couldn't verify the result", body: message };
  }
  return { kind: "unknown", submittedUnknown: d.submitted !== false, title: "Unknown outcome", body: `${message} If you approved the request in Phantom, recheck before trying again.` };
}

function addError(info, extra = {}) {
  return Object.assign(new Error(`${info.title}. ${info.body}`), { details: { preformatted: true }, kind: info.kind, ...extra });
}

// ---------- orchestration ----------
// Signs, submits, confirms and verifies an add-liquidity transaction, keeping a recovery record from
// before the broadcast. `signSendConfirm` is the shared runner from ./txRunner (injected so this
// module stays dependency-free). Resolves { signature, received } ONLY when the wallet's LP balance
// is seen to increase. Every other outcome throws an error whose message is ready to show and whose
// `kind` says what happened; uncertain outcomes are never reported as definite failures, and a
// timeout never discards the signature.
export async function submitAndVerifyAdd({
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
      saveAddAttempt(buildAddAttempt({ ...attemptFields, signature, blockhash, lastValidBlockHeight: transaction?.lastValidBlockHeight }));
      attemptSaved = true;
    } catch (err) {
      console.warn("Couldn't save the add-liquidity recovery record:", err);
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
        if (stage === "submitting" && signedTransaction?.signatures?.[0]) {
          try {
            record(base58Encode(signedTransaction.signatures[0]));
          } catch {
            // Falls back to the authoritative onSubmitted record below.
          }
        }
        onStage?.(stage);
      },
      onSubmitted: (sig) => record(sig), // authoritative signature returned by the RPC / wallet
    }));
  } catch (runErr) {
    const info = classifyAddError(runErr);
    const sig = runErr?.details?.signature;
    if (attemptSaved) {
      if (info.kind === "rpc_before_submission") {
        removeAddAttempt(wallet, poolId); // the RPC refused it: it was never broadcast
      } else if (info.kind === "failed_onchain") {
        updateAddAttempt(wallet, poolId, { status: "failed", ...(sig ? { signature: sig } : {}) });
      } else {
        // Uncertain outcome: ask the chain once. A lookup error leaves it "submitted" for a manual recheck.
        const saved = getUnresolvedAdd(wallet, poolId);
        if (saved) {
          try {
            const settled = await resolveAddAttempt(connection, saved, { readLpRaw, timeoutMs });
            updateAddAttempt(wallet, poolId, { status: settled.status, ...(settled.received ? { received: String(settled.received) } : {}) });
          } catch (lookupErr) {
            console.warn("Couldn't settle the add-liquidity attempt yet:", lookupErr);
          }
        }
      }
    } else if (sig && info.submittedUnknown) {
      // The signature exists but the early record couldn't be written: keep it now.
      record(sig);
    }
    throw addError(info, { cause: runErr, signature: sig || null });
  }

  let settled;
  try {
    const saved = getUnresolvedAdd(wallet, poolId) || buildAddAttempt({ ...attemptFields, signature, blockhash, lastValidBlockHeight: transaction?.lastValidBlockHeight });
    settled = await resolveAddAttempt(connection, { ...saved, signature }, { readLpRaw, timeoutMs });
  } catch (err) {
    console.warn("Add-liquidity verification unavailable:", err);
    settled = { status: "confirmed" };
  }

  if (settled.status !== "verified") {
    updateAddAttempt(wallet, poolId, { status: "confirmed" });
    throw addError(
      {
        kind: "unverified",
        title: "Confirmed, but not verified yet",
        body: "The transaction is confirmed, but your new LP tokens couldn't be seen yet. Use Recheck below, and don't add again.",
      },
      { signature }
    );
  }

  updateAddAttempt(wallet, poolId, { status: "verified", received: String(settled.received) });
  return { signature, received: settled.received };
}
