// Token-creation reliability helpers. Dependency-free (no Solana imports) so they can be unit
// tested in Node with fake connections.
//
//   - attempt records: saved BEFORE the signed transaction is broadcast, so a timeout or crash can
//     never lose the signature of a transaction that may have landed
//   - mint verification: reads the mint account and checks it against what was requested
//   - resolveAttempt: asks the chain what happened to an earlier attempt (recheck)
//   - classifyCreateError: separates definite failures from uncertain outcomes
//
// Attempt status:
//   submitted  broadcast attempted / may have landed. Outcome unknown.            (BLOCKS a new creation)
//   confirmed  landed, but the mint could not be verified yet.                    (BLOCKS a new creation)
//   verified   landed and the mint matches what was requested.                    (done)
//   failed     landed with an on-chain error: no token was created.               (safe to retry)
//   expired    blockhash expired and neither the tx nor the mint exists.          (safe to retry)
//   mismatch   landed, but the mint doesn't match the request (shown, final).     (not blocking)
import { CLUSTER } from "../config";

const KEY = `balnex:token-attempts:v1:${CLUSTER}`;
const EVENT = "balnex:token-attempts-changed";
export const UNRESOLVED = ["submitted", "confirmed"];
export const isUnresolved = (attempt) => UNRESOLVED.includes(attempt?.status);

// ---------- base58 (encode only; avoids adding a dependency) ----------
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(bytes) {
  const input = Array.from(bytes || []);
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros += 1;
  const digits = [];
  for (let i = zeros; i < input.length; i += 1) {
    let carry = input[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join("");
}

// ---------- timeouts ----------
export function withTimeout(promise, ms, label = "request") {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out`), { isTimeout: true })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---------- mint account parsing + verification ----------
// SPL Token mint layout (82 bytes): mintAuthority COption<Pubkey> (4+32), supply u64, decimals u8,
// isInitialized u8, freezeAuthority COption<Pubkey> (4+32).
export function parseMintAccount(data) {
  if (!data || data.length < 82) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const hasMintAuthority = view.getUint32(0, true) === 1;
  const hasFreezeAuthority = view.getUint32(46, true) === 1;
  return {
    mintAuthority: hasMintAuthority ? base58Encode(data.subarray(4, 36)) : null,
    supply: view.getBigUint64(36, true),
    decimals: data[44],
    isInitialized: data[45] === 1,
    freezeAuthority: hasFreezeAuthority ? base58Encode(data.subarray(50, 82)) : null,
  };
}

// expected: { mint, programId, decimals, supplyRaw (bigint), mintAuthority (base58|null), freezeAuthority (base58|null) }
// Resolves { state: "ok" } | { state: "missing" } | { state: "mismatch", problems: [...] }.
// THROWS on RPC errors/timeouts: callers must treat that as "couldn't verify", never as a result.
export async function verifyMintOnChain(connection, expected, { timeoutMs = 10000 } = {}) {
  const account = await withTimeout(connection.getAccountInfo(expected.mintKey ?? expected.mint, "confirmed"), timeoutMs, "mint lookup");
  if (!account) return { state: "missing" };

  const problems = [];
  if (expected.programId && account.owner?.toBase58?.() !== expected.programId) problems.push("The mint account isn't owned by the SPL Token program.");
  const parsed = parseMintAccount(account.data);
  if (!parsed || !parsed.isInitialized) {
    problems.push("The mint account isn't an initialized SPL mint.");
  } else {
    if (parsed.decimals !== expected.decimals) problems.push(`Decimals are ${parsed.decimals}, expected ${expected.decimals}.`);
    if (parsed.supply !== expected.supplyRaw) problems.push(`Supply is ${parsed.supply}, expected ${expected.supplyRaw} (smallest units).`);
    if (parsed.mintAuthority !== expected.mintAuthority) {
      problems.push(expected.mintAuthority ? "Mint authority isn't your wallet." : "Mint authority was supposed to be revoked but is still set.");
    }
    if (parsed.freezeAuthority !== expected.freezeAuthority) {
      problems.push(expected.freezeAuthority ? "Freeze authority isn't your wallet." : "Freeze authority was supposed to be revoked but is still set.");
    }
  }
  return problems.length ? { state: "mismatch", problems } : { state: "ok" };
}

// ---------- attempt storage ----------
function read() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.filter((r) => r && r.mint && r.wallet && r.cluster === CLUSTER) : [];
  } catch {
    return [];
  }
}

function write(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Without storage the recovery record can't survive a refresh.
  }
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    // No window (tests).
  }
}

export const ATTEMPTS_EVENT = EVENT;
export const getAttempts = (wallet) => read().filter((r) => r.wallet === wallet).sort((a, b) => b.createdAt - a.createdAt);
export const getUnresolvedAttempt = (wallet) => getAttempts(wallet).find(isUnresolved) || null;
// What the UI shows: unresolved attempts, then the latest finished-but-not-verified one.
export const getAttemptToShow = (wallet) => getAttempts(wallet).find((a) => a.status !== "verified") || null;

export function saveAttempt(attempt) {
  write([attempt, ...read().filter((r) => !(r.wallet === attempt.wallet && r.mint === attempt.mint))]);
}

export function updateAttempt(wallet, mint, patch) {
  write(read().map((r) => (r.wallet === wallet && r.mint === mint ? { ...r, ...patch, updatedAt: Date.now() } : r)));
}

export function removeAttempt(wallet, mint) {
  write(read().filter((r) => !(r.wallet === wallet && r.mint === mint)));
}

// Only what's needed to recover and to re-verify. No image/description.
export function buildAttempt({ wallet, mint, tokenAccount, signature, blockhash, name, symbol, supply, decimals, mintRevoked, freezeRevoked, metadataAttached, updateRevoked, metadataUri, now = Date.now() }) {
  return {
    wallet,
    cluster: CLUSTER,
    mint,
    tokenAccount,
    signature: signature || null,
    blockhash: blockhash || null,
    name,
    symbol,
    supply: String(supply),
    decimals: Number(decimals),
    mintRevoked: Boolean(mintRevoked),
    freezeRevoked: Boolean(freezeRevoked),
    metadataAttached: Boolean(metadataAttached),
    updateRevoked: Boolean(updateRevoked),
    metadataUri: metadataUri || "",
    status: "submitted",
    createdAt: now,
    updatedAt: now,
  };
}

// Expected on-chain mint state for an attempt record.
export function expectedFromAttempt(attempt, programId) {
  return {
    mint: attempt.mint,
    programId,
    decimals: attempt.decimals,
    supplyRaw: BigInt(attempt.supply) * 10n ** BigInt(attempt.decimals),
    mintAuthority: attempt.mintRevoked ? null : attempt.wallet,
    freezeAuthority: attempt.freezeRevoked ? null : attempt.wallet,
  };
}

// ---------- recheck ----------
// Asks the chain what happened to a saved attempt. Never concludes failure from a lookup error:
// RPC errors and timeouts while looking up the signature propagate to the caller (shown as
// "couldn't check right now"). `toKey` converts a base58 string to a PublicKey for real connections.
// Returns { status, message, problems? } where status is one of the attempt statuses above.
export async function resolveAttempt(connection, attempt, { programId, timeoutMs = 10000, toKey = (value) => value } = {}) {
  const verifyMint = async () => {
    let result;
    try {
      result = await verifyMintOnChain(connection, { ...expectedFromAttempt(attempt, programId), mintKey: toKey(attempt.mint) }, { timeoutMs });
    } catch {
      return {
        status: "confirmed",
        message: "The transaction is confirmed, but the mint couldn't be verified right now. Recheck in a moment.",
      };
    }
    if (result.state === "ok") return { status: "verified", message: "Confirmed and verified on-chain." };
    if (result.state === "mismatch") {
      return { status: "mismatch", problems: result.problems, message: "The transaction confirmed, but the mint doesn't match what was requested." };
    }
    return { status: "confirmed", message: "The transaction is confirmed, but the mint account isn't visible yet. Recheck in a moment." };
  };

  if (!attempt.signature) {
    return { status: "submitted", message: "No transaction signature was recorded, so this can't be checked automatically." };
  }

  const { value } = await withTimeout(connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true }), timeoutMs, "status lookup");
  const status = value?.[0] || null;

  if (status?.err) return { status: "failed", message: "The transaction failed on-chain, so no token was created. Nothing needs recovering." };
  if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return verifyMint();
  if (status) {
    return { status: "submitted", message: "The transaction was submitted but isn't confirmed yet. It may still land, so don't create another token. Recheck in a moment." };
  }

  // No status. Only call it expired if the blockhash is dead AND the mint account doesn't exist.
  const valid = attempt.blockhash
    ? await withTimeout(connection.isBlockhashValid(attempt.blockhash, { commitment: "confirmed" }), timeoutMs, "blockhash check").then((r) => r.value).catch(() => null)
    : null;
  if (valid === false) {
    const mintAccount = await withTimeout(connection.getAccountInfo(toKey(attempt.mint), "confirmed"), timeoutMs, "mint lookup");
    if (!mintAccount) return { status: "expired", message: "The transaction expired and was never found on-chain, so no token was created." };
    return verifyMint(); // the mint exists even though no status was found: verify it instead of guessing
  }
  return { status: "submitted", message: "The transaction hasn't been found yet and may still land. Don't create another token. Recheck in a moment." };
}

// ---------- error classification ----------
const codeOf = (err) => err?.error?.code ?? err?.code;
export const isUserRejection = (err) => codeOf(err) === 4001 || /reject|declin|cancel/i.test(err?.error?.message || err?.message || "");

// A submission error that proves the RPC refused the transaction (preflight/simulation failure).
// Anything else (fetch failure, timeout, 5xx, rate limit) may have happened after the node got it.
export function isDefiniteSubmissionRejection(cause) {
  if (!cause) return false;
  if (cause.name === "SendTransactionError" || Array.isArray(cause.logs)) return true;
  return cause.name === "SolanaJSONRPCError" && codeOf(cause) === -32002;
}

// kind: rejected | signing_failed | rpc_before_submission | submission_uncertain | failed_onchain |
//       expired | confirmation_timeout | verification | unknown
// `submittedUnknown` is true when the transaction may have reached the chain.
export function classifyCreateError(err) {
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
      title: d.staleBlockhash ? "The transaction expired before signing" : "Couldn't prepare the token",
      body: `${message}${/nothing was sent/i.test(message) ? "" : " Nothing was sent."}`,
    };
  }
  if (stage === "submission") {
    if (isDefiniteSubmissionRejection(d.cause)) {
      return { kind: "rpc_before_submission", submittedUnknown: false, title: "The RPC rejected the transaction", body: `${message} It was not accepted, so nothing was created.` };
    }
    return {
      kind: "submission_uncertain",
      submittedUnknown: true,
      title: "The result is uncertain",
      body: "Sending the transaction didn't get a clear answer from the RPC. It may or may not have been received. Don't create another token until it's rechecked.",
    };
  }
  if (stage === "confirmation") {
    if (d.landed === "failed") {
      return { kind: "failed_onchain", submittedUnknown: false, title: "The transaction failed on-chain", body: `${message} No token was created.` };
    }
    if (/expired/i.test(message)) {
      return { kind: "expired", submittedUnknown: true, title: "The transaction may have expired", body: "Its blockhash expired before a confirmation was seen. Recheck to confirm that no token was created before trying again." };
    }
    return { kind: "confirmation_timeout", submittedUnknown: true, title: "Confirmation is taking longer than expected", body: "The transaction was submitted but isn't confirmed yet. It may still land. Don't create another token; recheck its status." };
  }
  if (stage === "verification") {
    return { kind: "verification", submittedUnknown: true, title: "Couldn't verify the token", body: message };
  }
  return { kind: "unknown", submittedUnknown: d.submitted !== false, title: "Unknown outcome", body: `${message} If you approved the request in Phantom, recheck before trying again.` };
}

// ---------- orchestration ----------
function creationError(info, extra = {}) {
  return Object.assign(new Error(`${info.title}. ${info.body}`), { details: { preformatted: true }, kind: info.kind, ...extra });
}

// Signs, submits, confirms and verifies a token-creation transaction, keeping a recovery record
// from before the broadcast. `signSendConfirm` is the shared runner from ./txRunner (injected so
// this module stays dependency-free). Resolves { signature } ONLY when the mint is verified.
// Every other outcome throws an error whose message is ready to show and whose `kind` says what
// happened; uncertain outcomes are never reported as definite failures.
export async function submitAndVerifyToken({
  connection,
  transaction,
  signTransaction,
  signSendConfirm,
  attemptFields,
  blockhash,
  programId,
  mintKey,
  toKey = (value) => value,
  timeoutMs = 10000,
}) {
  const { wallet, mint } = attemptFields;
  let signedTransaction = null;
  let attemptSaved = false;

  // Written BEFORE the broadcast (the signature is known once the wallet has signed), so a
  // timeout, crash or refresh can't lose a transaction that may land.
  const record = (signature) => {
    try {
      saveAttempt(buildAttempt({ ...attemptFields, signature, blockhash }));
      attemptSaved = true;
    } catch (err) {
      console.warn("Couldn't save the token recovery record:", err);
    }
  };

  let signature;
  try {
    ({ signature } = await signSendConfirm({
      connection,
      transaction,
      signTransaction: async (tx) => {
        signedTransaction = await signTransaction(tx);
        return signedTransaction;
      },
      onStage: (stage) => {
        if (stage === "submitting" && signedTransaction?.signature) record(base58Encode(signedTransaction.signature));
      },
      onSubmitted: (sig) => record(sig), // authoritative signature returned by the RPC
    }));
  } catch (runErr) {
    const info = classifyCreateError(runErr);
    if (attemptSaved) {
      if (info.kind === "rpc_before_submission") {
        removeAttempt(wallet, mint); // the RPC refused it: it was never broadcast
      } else if (info.kind === "failed_onchain") {
        updateAttempt(wallet, mint, { status: "failed", ...(runErr?.details?.signature ? { signature: runErr.details.signature } : {}) });
      } else {
        // Uncertain outcome: ask the chain once. A lookup error leaves it "submitted" for a manual recheck.
        const saved = getUnresolvedAttempt(wallet);
        if (saved) {
          try {
            const settled = await resolveAttempt(connection, saved, { programId, toKey, timeoutMs });
            updateAttempt(wallet, mint, { status: settled.status, problems: settled.problems });
          } catch (lookupErr) {
            console.warn("Couldn't settle the token attempt yet:", lookupErr);
          }
        }
      }
    }
    throw creationError(info, { cause: runErr });
  }

  // Verify the mint before reporting success. Unavailable verification is an unverified recovery
  // state: neither success nor failure.
  let verification;
  try {
    verification = await verifyMintOnChain(
      connection,
      { ...expectedFromAttempt(buildAttempt({ ...attemptFields, signature }), programId), mintKey: mintKey ?? toKey(mint) },
      { timeoutMs }
    );
  } catch (err) {
    console.warn("Mint verification unavailable:", err);
    verification = { state: "unavailable" };
  }

  if (verification.state === "mismatch") {
    updateAttempt(wallet, mint, { status: "mismatch", problems: verification.problems });
    throw creationError(
      { kind: "mismatch", title: "The token doesn't match your request", body: `The transaction confirmed, but ${verification.problems.join(" ")}` },
      { problems: verification.problems }
    );
  }
  if (verification.state !== "ok") {
    updateAttempt(wallet, mint, { status: "confirmed" });
    throw creationError({
      kind: "unverified",
      title: "Confirmed, but not verified yet",
      body: "The transaction is confirmed, but the token couldn't be verified yet. Use Recheck below, and don't create another token.",
    });
  }

  updateAttempt(wallet, mint, { status: "verified" });
  return { signature };
}
