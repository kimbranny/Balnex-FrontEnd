// Recovery records for Raydium pool creation. Dependency-free so it can be unit-tested in Node.
//
// A pool record is written the moment the wallet-signed transaction is SUBMITTED (before it is
// confirmed or verified), marked recovery: "submitted". It is only an unverified pointer: the chain
// decides what really happened. Verified records carry no `recovery` field, so records saved by
// earlier versions keep working unchanged.
export const RECOVERY_SUBMITTED = "submitted";

export const isRecoveryRecord = (record) => record?.recovery === RECOVERY_SUBMITTED;

export function buildSubmittedRecord({ prepared, owner, cluster, mint, symbol, name, signature, blockhash, lastValidBlockHeight = null, expectedPool = null, solRaw, tokenDeposited, now = Date.now() }) {
  return {
    poolId: prepared.poolId,
    owner,
    cluster,
    mint,
    symbol: symbol || "",
    name: name || "",
    signature,
    blockhash: blockhash || null,
    lastValidBlockHeight: lastValidBlockHeight ?? null,
    // What the reviewed transaction fixed about the pool (vaults, mints, LP mint, authority, creator): lets a reload verify strongly.
    expectedPool: expectedPool || null,
    lpMint: prepared.lpMint,
    programId: prepared.programId,
    solDeposited: String(solRaw),
    tokenDeposited,
    createdAt: now,
    recovery: RECOVERY_SUBMITTED,
  };
}

// What a submitted transaction means, from getSignatureStatuses (status) and isBlockhashValid.
//   failed    landed and errored: no pool was created
//   confirmed landed fine (the pool account may just not be visible yet)
//   expired   blockhash is dead and it was never found: it did not land
//   pending   unknown or still able to land: do NOT assume it failed
export function classifySubmission(status, blockhashValid) {
  if (status?.err) return "failed";
  if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return "confirmed";
  if (status) return "pending";
  if (blockhashValid === false) return "expired";
  return "pending";
}

// Maps a classification to the status/message shown for a pool whose account isn't on-chain yet.
export function describeSubmission(kind) {
  switch (kind) {
    case "failed":
      return { status: "failed", message: "The pool transaction failed on-chain, so no pool was created. Nothing needs recovering." };
    case "expired":
      return { status: "expired", message: "The pool transaction expired and was never found on-chain, so it did not land. No pool was created." };
    case "confirmed":
      return { status: "submitted", message: "The transaction is confirmed but the pool account isn't visible yet. Recheck in a moment." };
    default:
      return { status: "submitted", message: "The pool transaction was submitted but isn't confirmed yet. It may still land, so don't create another pool. Recheck in a moment." };
  }
}

// A new creation may only be built when the earlier attempt is definitely over.
// Anything else (still pending, verified, RPC error) blocks it, so a transaction that may have
// landed is never blindly repeated.
export const mayRebuildAfter = (status) => status === "failed" || status === "expired";

// The record can be removed from the list only when it is definitely not a live pool attempt.
export const canForgetRecord = (record, status) => !isRecoveryRecord(record) || mayRebuildAfter(status);

// Whether a record may be called "verified" without (or with) the strong on-chain check. Pure, so the rule is testable.
//   run                      the record carries the reviewed pool details and a strong verifier is available: run it
//   blocked-no-verifier      the record carries them but no verifier was supplied: fail closed
//   blocked-no-expected-pool a Devnet recovery record from this flow without the reviewed pool details: cannot advance
//   skip                     older / discovered records and every Mainnet record: behaviour unchanged
export function strongCheckPlan(record, { requireStrong = false, hasStrongVerifier = false } = {}) {
  if (record?.expectedPool) return hasStrongVerifier ? "run" : "blocked-no-verifier";
  if (requireStrong && isRecoveryRecord(record)) return "blocked-no-expected-pool";
  return "skip";
}
