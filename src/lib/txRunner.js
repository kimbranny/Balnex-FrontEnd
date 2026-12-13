// Staged transaction runner.
//
// Splits "build -> simulate -> sign -> submit -> confirm -> verify" into separate
// steps so a failure always says WHICH step failed, and whether anything was sent.
// It never touches private keys; the wallet signs inside the wallet app.
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { feeFromMessage, hasExactPriceThenLimit } from "./computeBudget";
import { beginTxActivity } from "./txActivity";

const KNOWN_PROGRAMS = {
  [SystemProgram.programId.toBase58()]: "System",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSuEb: "Token-2022",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated Token",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: "Memo",
};

const MAX_TX_BYTES = 1232;

const isVersioned = (tx) => !!tx && typeof tx.version !== "undefined" && !!tx.message;
export const messageOf = (tx) => (isVersioned(tx) ? tx.message : tx.compileMessage());

// The fee the cluster will charge for this exact message (base + priority), computed from the message itself.
export const describeFee = (tx) => feeFromMessage(messageOf(tx));

// Legacy transactions need wrapping because simulateTransaction's options form
// only exists for VersionedTransaction.
export const toSimulatable = (tx) => (isVersioned(tx) ? tx : new VersionedTransaction(tx.compileMessage()));

export const STAGES = {
  prepare: "Preparing",
  simulation: "Simulation",
  signing: "Wallet signing",
  submission: "Submission",
  confirmation: "Confirmation",
  verification: "Verification",
};

export class StageError extends Error {
  constructor(stage, message, details = {}) {
    super(message);
    this.name = "StageError";
    this.stage = stage;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Solana RPC errors look like { InstructionError: [index, { Custom: 6001 }] } or a string.
export function parseTxError(txError) {
  if (!txError) return {};
  if (typeof txError === "string") return { programError: txError };
  const instruction = txError.InstructionError;
  if (Array.isArray(instruction)) {
    const [index, detail] = instruction;
    return {
      instructionIndex: index,
      programError: typeof detail === "string" ? detail : JSON.stringify(detail),
    };
  }
  return { programError: JSON.stringify(txError) };
}

// Pulls the useful, non-sensitive facts out of any error for the diagnostics panel.
export function describeError(error) {
  const details = error?.details || {};
  const inner = error?.details?.cause || error?.error || error?.cause;
  return {
    stage: error?.stage || "unknown",
    name: error?.name,
    message: error?.message,
    submitted: details.submitted ?? null,
    inspection: details.inspection ?? null,
    transactionFormat: details.transactionFormat ?? null,
    fallbackNotes: details.fallbackNotes ?? null,
    signingAttempts: details.attempts ?? null,
    timeline: details.timeline ?? null,
    walletRoute: details.walletRoute ?? null,
    blockhashFailure: details.blockhashFailure ?? null,
    walletErrorCode: inner?.code ?? null,
    walletErrorMessage: inner?.message ?? null,
    signature: details.signature ?? null,
    instructionIndex: details.instructionIndex ?? null,
    programError: details.programError ?? null,
    confirmationStatus: details.status ?? null,
    rpcResponse: details.rpc ?? null,
    logs: details.logs ?? null,
    extra: details.extra ?? null,
    stack: error?.stack ?? null,
  };
}

// Short, honest text for the user: what happened and whether SOL could have moved.
export function userMessage(error) {
  const stage = error?.stage || "unknown";
  const d = error?.details || {};

  if (stage === "prepare") {
    return {
      title: "Couldn't prepare the pool",
      outcome: "Nothing was sent. No SOL or tokens moved.",
      body: error.message,
    };
  }
  if (stage === "simulation") {
    return {
      title: "The pool transaction would fail",
      outcome: "Nothing was sent. The check ran before opening your wallet, so no SOL or tokens moved.",
      body: error.message,
    };
  }
  if (stage === "signing") {
    return {
      title: "Wallet signing failed",
      outcome: "Nothing was submitted. No SOL or tokens moved. (The transaction passed simulation on the network before your wallet opened.)",
      body: error.message,
    };
  }
  if (stage === "submission") {
    return {
      title: "The network rejected the transaction",
      outcome: "It was not accepted by the network. No SOL or tokens moved.",
      body: error.message,
    };
  }
  if (stage === "confirmation") {
    if (d.landed === "confirmed") {
      return {
        title: "Already completed",
        outcome: "A previous transaction went through. Nothing more was sent or charged.",
        body: error.message,
      };
    }
    if (d.landed === "failed") {
      return {
        title: "Submitted, but it failed on-chain",
        outcome: "The transaction was processed and failed, so the pool was not created. Only the network fee is spent.",
        body: error.message,
      };
    }
    return {
      title: "Submitted, still awaiting confirmation",
      outcome: "We couldn't confirm it in time. It may still succeed. Check the transaction link before trying again.",
      body: error.message,
    };
  }
  if (stage === "verification") {
    return {
      title: "Confirmed, but the pool wasn't found",
      outcome: "The transaction went through, but the pool account could not be verified. Check the transaction link.",
      body: error.message,
    };
  }
  return {
    title: "Something went wrong",
    outcome: "We couldn't tell how far it got. Check your wallet activity before retrying.",
    body: error?.message || "Unknown error.",
  };
}

// Re-compiles the SAME instructions without Address Lookup Tables (as a legacy message),
// with a fresh blockhash. No instruction is added, removed or reordered; the caller
// re-inspects and re-simulates the result before the wallet sees it.
export async function rebuildWithoutLookupTables(connection, tx, feePayer) {
  const message = messageOf(tx);
  const lookups = message.addressTableLookups || [];
  const alts = (
    await Promise.all(lookups.map((l) => connection.getAddressLookupTable(l.accountKey).catch(() => null)))
  )
    .map((r) => r?.value)
    .filter(Boolean);
  if (alts.length !== lookups.length) {
    throw new StageError("prepare", "Couldn't load the lookup table needed to rebuild the transaction.", { submitted: false });
  }

  const decompiled = TransactionMessage.decompile(message, { addressLookupTableAccounts: alts });
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  decompiled.recentBlockhash = blockhash;
  decompiled.payerKey = feePayer;
  return new VersionedTransaction(decompiled.compileToLegacyMessage());
}

// Looks inside the transaction BEFORE the wallet sees it. Contains only public data
// (addresses, sizes, instruction programs); never keys.
export async function inspectTransaction(connection, tx, owner, expectedProgramId) {
  const message = messageOf(tx);
  const version = isVersioned(tx) ? tx.version : "legacy";
  const lookups = message.addressTableLookups || [];

  let altAccounts = [];
  if (lookups.length) {
    const results = await Promise.all(lookups.map((l) => connection.getAddressLookupTable(l.accountKey).catch(() => null)));
    altAccounts = results.map((r) => r?.value).filter(Boolean);
  }
  const keys = message.getAccountKeys({ addressLookupTableAccounts: altAccounts });

  const instructions = message.compiledInstructions.map((ix, index) => {
    const programId = keys.get(ix.programIdIndex).toBase58();
    return {
      index,
      programId,
      program: KNOWN_PROGRAMS[programId] || "other",
      accounts: ix.accountKeyIndexes.length,
      dataBytes: ix.data.length,
    };
  });

  const required = message.header.numRequiredSignatures;
  const signerKeys = [];
  for (let i = 0; i < required; i += 1) signerKeys.push(keys.get(i).toBase58());
  const present = [];
  if (isVersioned(tx)) {
    tx.signatures.forEach((sig, i) => {
      if (sig.some((b) => b !== 0)) present.push(signerKeys[i]);
    });
  } else {
    tx.signatures.forEach((entry) => {
      if (entry.signature) present.push(entry.publicKey.toBase58());
    });
  }

  let sizeBytes = null;
  let sizeError = null;
  try {
    sizeBytes = isVersioned(tx) ? tx.serialize().length : tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  } catch (err) {
    sizeError = err?.message || String(err);
  }

  const blockhash = message.recentBlockhash;
  const blockhashValid = await connection
    .isBlockhashValid(blockhash, { commitment: "confirmed" })
    .then((r) => r.value)
    .catch(() => null);

  const programIds = [...new Set(instructions.map((i) => i.programId))];
  const programInfos = await connection.getMultipleAccountsInfo(programIds.map((p) => new PublicKey(p)), "confirmed").catch(() => []);
  const programs = programIds.map((id, i) => ({
    programId: id,
    name: KNOWN_PROGRAMS[id] || "other",
    exists: programInfos[i] ? true : programInfos.length ? false : null,
    executable: programInfos[i]?.executable ?? null,
  }));

  const ownerKey = owner.toBase58();
  const balance = await connection.getBalance(owner, "confirmed").catch(() => null);

  const inspection = {
    version,
    feePayer: keys.get(0).toBase58(),
    feePayerIsWallet: keys.get(0).toBase58() === ownerKey,
    recentBlockhash: blockhash,
    blockhashValid,
    usesAddressLookupTables: lookups.length > 0,
    lookupTables: lookups.map((l) => l.accountKey.toBase58()),
    instructionCount: instructions.length,
    instructions,
    requiredSigners: signerKeys,
    alreadySignedBy: present,
    walletStillNeedsToSign: signerKeys.includes(ownerKey) && !present.includes(ownerKey),
    otherSignersMissing: signerKeys.filter((k) => k !== ownerKey && !present.includes(k)),
    sizeBytes,
    sizeLimitBytes: MAX_TX_BYTES,
    sizeError,
    programs,
    expectedProgramInvoked: expectedProgramId ? programIds.includes(expectedProgramId) : null,
    walletBalanceLamports: balance,
  };

  const problems = [];
  if (!inspection.feePayerIsWallet) problems.push("The fee payer isn't your connected wallet.");
  if (!inspection.walletStillNeedsToSign) problems.push("Your wallet isn't a required signer of this transaction.");
  if (inspection.otherSignersMissing.length) problems.push("A required non-wallet signature is missing.");
  if (sizeError || (sizeBytes && sizeBytes > MAX_TX_BYTES)) problems.push(`The transaction is too large to send (${sizeBytes ?? sizeError}).`);
  if (blockhashValid === false) problems.push("The transaction's blockhash has already expired.");
  if (programs.some((p) => p.exists === false)) problems.push("An instruction targets a program that doesn't exist on this network.");
  if (expectedProgramId && !inspection.expectedProgramInvoked) problems.push("The transaction doesn't call the expected Raydium CPMM program.");
  inspection.problems = problems;

  console.log("[BALNEX] pre-sign transaction inspection", inspection);
  return inspection;
}

// Simulates the exact transaction (no signature needed) and measures how much SOL it
// would take from the wallet. Fails early, before the wallet opens, with program logs.
export async function simulateWithCost(connection, rawTransaction, owner) {
  const transaction = toSimulatable(rawTransaction);
  const before = await connection.getBalance(owner, "confirmed");

  let response;
  try {
    response = await connection.simulateTransaction(transaction, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [owner.toBase58()] },
    });
  } catch (err) {
    throw new StageError("simulation", `The network couldn't simulate the transaction: ${err?.message || err}`, {
      submitted: false,
      cause: err,
    });
  }

  const { err, logs, unitsConsumed, accounts } = response.value;
  if (err) {
    const parsed = parseTxError(err);
    throw new StageError(
      "simulation",
      `Simulation failed${parsed.programError ? ` (${parsed.programError})` : ""}. ${lastLogLine(logs)}`.trim(),
      { submitted: false, logs, rpc: { err }, ...parsed }
    );
  }

  const after = accounts?.[0]?.lamports;
  return {
    before,
    after: typeof after === "number" ? after : null,
    outflow: typeof after === "number" ? before - after : null,
    logs,
    unitsConsumed,
  };
}

function lastLogLine(logs) {
  if (!Array.isArray(logs) || logs.length === 0) return "";
  const hit = [...logs].reverse().find((line) => /error|fail|insufficient|exceeded/i.test(line));
  return hit ? `Last program message: ${hit}` : "";
}

async function waitForSignature(connection, signature, blockhash, timeoutMs = 90000) {
  const started = Date.now();
  let lastStatus = null;
  let rpcFailures = 0;

  while (Date.now() - started < timeoutMs) {
    try {
      const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const status = value[0];
      lastStatus = status || lastStatus;

      if (status?.err) return { state: "failed", status };
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
        return { state: "confirmed", status };
      }

      if (!status && blockhash) {
        const valid = await connection.isBlockhashValid(blockhash, { commitment: "confirmed" }).catch(() => null);
        if (valid && valid.value === false) {
          await sleep(2500);
          const recheck = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
          if (!recheck.value[0]) return { state: "expired", status: null };
        }
      }
    } catch (err) {
      rpcFailures += 1;
      if (rpcFailures >= 5) throw err;
    }
    await sleep(1500);
  }

  return { state: "timeout", status: lastStatus };
}

async function fetchFailureDetails(connection, signature) {
  try {
    const tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    return { logs: tx?.meta?.logMessages ?? null, err: tx?.meta?.err ?? null };
  } catch {
    return { logs: null, err: null };
  }
}

// Sign with the wallet, submit with preflight, then wait for a real confirmation.
// Throws StageError for every failure; resolves only when the transaction confirmed.
// `method` is chosen by the USER, never switched automatically:
//   "sign"        wallet signs, BALNEX submits (default)
//   "signAndSend" Phantom's own sign-and-send (only when the user picks it after a failure)
// Exactly ONE wallet request is made per call. After any failure (including Phantom's -32603)
// nothing is retried here; the caller must rebuild from fresh chain state on user request.
async function signSendConfirmWork({ connection, transaction, signTransaction, sendTransaction, onStage, onSubmitted, method = "sign", context = {}, refreshBlockhash = false, reviewedFeeLamports = null, enforceIntegrity = false, expectedBudget = null, maxFeeLamports = null, onBeforeSend = null, confirmTimeoutMs = 90000 }) {
  const message = messageOf(transaction);
  // Timing facts for failure reports: which endpoint, which blockhash, how old it was, block heights at each step.
  const timeline = {
    endpoint: endpointIdentity(connection),
    walletMethod: method === "signAndSend" ? "signAndSendTransaction" : "signTransaction",
    transactionFormat: isVersioned(transaction) ? `v${transaction.version}` : "legacy",
    blockhash: message.recentBlockhash,
    lastValidBlockHeight: transaction.lastValidBlockHeight ?? null,
    blockhashAcquiredAt: transaction.blockhashAcquiredAt ? new Date(transaction.blockhashAcquiredAt).toISOString() : null,
    ageAtSignRequestMs: transaction.blockhashAcquiredAt ? Date.now() - transaction.blockhashAcquiredAt : null,
  };
  try {
    return await signSendConfirmInner({ connection, transaction, signTransaction, sendTransaction, onStage, onSubmitted, method, timeline, refreshBlockhash, reviewedFeeLamports, enforceIntegrity, expectedBudget, maxFeeLamports, onBeforeSend, confirmTimeoutMs });
  } catch (err) {
    if (err instanceof StageError) {
      finalizeTimeline(timeline);
      err.details = { ...context, timeline, ...err.details };
    }
    throw err;
  }
}

// The whole of signing, sending and confirming is one "transaction in progress" window: unrelated wallet prompts (the launch
// lock's message signatures) wait until it ends. This changes nothing about the transaction itself.
export async function signSendConfirm(args) {
  const end = beginTxActivity();
  try {
    return await signSendConfirmWork(args);
  } finally {
    end();
  }
}

const isPhantomInternal = (err) => {
  const code = err?.error?.code ?? err?.code;
  const raw = err?.error?.message || err?.message || "";
  return code === -32603 || /^unexpected error$/i.test(raw.trim());
};
const isUserReject = (err) => {
  const code = err?.error?.code ?? err?.code;
  return code === 4001 || /reject|declin|cancel/i.test(err?.error?.message || err?.message || "");
};

// Public, credential-free identity of the RPC endpoint (host only; providers that put a key in the path or query are safe).
export function endpointIdentity(connection) {
  try {
    return new URL(connection?.rpcEndpoint).host || null;
  } catch {
    return null;
  }
}

// Block height WITH the time the reading came back, so the real block production rate can be computed afterwards.
const readHeight = async (connection) => {
  const startedAt = Date.now();
  let height = null;
  try {
    const h = await connection.getBlockHeight?.("confirmed");
    height = typeof h === "number" ? h : null;
  } catch {
    height = null;
  }
  const endedAt = Date.now();
  return { height, at: new Date(endedAt).toISOString(), rttMs: endedAt - startedAt };
};

// Network fee for a built transaction, from the cluster itself (getFeeForMessage covers the base signature fee AND any
// priority fee set through Compute Budget instructions). It is never guessed: one retry, then a clear failure, so a cost
// review can't show an invented number. Rent for new accounts and the liquidity deposit are NOT part of this value.
export async function estimateNetworkFee(connection, tx) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const message = messageOf(tx);
      const res = await connection.getFeeForMessage(message, "confirmed");
      if (typeof res?.value === "number") return res.value;
      lastErr = new Error("the network returned no fee for this transaction (its blockhash may be unknown to this RPC)");
    } catch (err) {
      lastErr = err;
    }
    await sleep(700);
  }
  throw new StageError("prepare", `Couldn't get the network fee from ${endpointIdentity(connection) || "the RPC"} (${lastErr?.message || lastErr}). Nothing was sent. Try again in a moment.`, {
    submitted: false,
    cause: lastErr,
    feeEstimateFailed: true,
  });
}

// Tells apart the three ways "Blockhash not found" can happen, from numbers rather than guesses.
async function classifyBlockhashFailure(connection, tl) {
  const valid = await connection.isBlockhashValid(tl.blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
  tl.blockhashValidAfterFailure = valid;
  if (tl.lastValidBlockHeight != null && tl.heightAtSubmit != null && tl.heightAtSubmit > tl.lastValidBlockHeight) return "expired";
  if (valid === false) return "expired";
  if (valid === true) return "rpc_disagrees";
  return "unknown";
}
const BLOCKHASH_TEXT = {
  expired: "The blockhash expired before the transaction reached the network (too long between building and approving).",
  rpc_disagrees: "The blockhash is still valid on the network but the node that ran the pre-send check doesn't know it (RPC node lag or a different endpoint).",
  unknown: "The network doesn't recognise the blockhash and it couldn't be determined whether it expired.",
};

// Everything about a legacy transaction EXCEPT its recent blockhash: fee payer, account list, header and every compiled
// instruction (program, account indexes, data). Two transactions with the same fingerprint are the same operation.
export function legacyFingerprint(tx) {
  const m = tx.compileMessage();
  return JSON.stringify({
    payer: tx.feePayer?.toBase58?.() ?? null,
    header: m.header,
    keys: m.accountKeys.map((k) => k.toBase58()),
    ix: m.instructions.map((i) => ({ p: i.programIdIndex, a: [...i.accounts], d: i.data })),
    signers: tx.signatures.map((x) => x.publicKey.toBase58()),
  });
}

// Gives an UNSIGNED legacy transaction a fresh blockhash and lastValidBlockHeight right before the wallet is asked to sign,
// so slow wallets (Phantom mobile) get the whole blockhash lifetime instead of what is left of it after the review.
// It proves nothing else changed (same fingerprint) and re-prices the fee on the refreshed message. It never touches a
// transaction that already carries a signature, and it runs strictly BEFORE signing, never after.
export async function refreshLegacyBlockhash(connection, tx, { reviewedFeeLamports = null, timeline = {} } = {}) {
  if (isVersioned(tx)) return { refreshed: false, reason: "versioned" };
  if (tx.signatures?.some((x) => x.signature)) return { refreshed: false, reason: "already-signed" };

  const before = legacyFingerprint(tx);
  const previous = { blockhash: tx.recentBlockhash, lastValidBlockHeight: tx.lastValidBlockHeight ?? null, at: tx.blockhashAcquiredAt };
  let latest;
  try {
    latest = await connection.getLatestBlockhash("confirmed");
  } catch (err) {
    throw new StageError("prepare", `Couldn't get a fresh blockhash from ${endpointIdentity(connection) || "the RPC"} (${err?.message || err}). Nothing was signed or sent.`, { submitted: false, cause: err });
  }
  tx.recentBlockhash = latest.blockhash;
  tx.lastValidBlockHeight = latest.lastValidBlockHeight;
  tx.blockhashAcquiredAt = Date.now();

  const restore = () => {
    tx.recentBlockhash = previous.blockhash;
    tx.lastValidBlockHeight = previous.lastValidBlockHeight ?? undefined;
    tx.blockhashAcquiredAt = previous.at;
  };
  if (legacyFingerprint(tx) !== before) {
    restore();
    throw new StageError("prepare", "Refreshing the blockhash would have changed the transaction, so it was cancelled. Nothing was signed or sent.", { submitted: false });
  }

  let fee;
  try {
    fee = await estimateNetworkFee(connection, tx);
  } catch (err) {
    restore();
    throw err;
  }
  if (reviewedFeeLamports != null && fee > reviewedFeeLamports) {
    restore();
    throw new StageError("prepare", `The network fee rose from ${reviewedFeeLamports} to ${fee} lamports while refreshing. Review the cost again. Nothing was signed or sent.`, { submitted: false, feeChanged: true });
  }
  Object.assign(timeline, {
    refreshedBeforeSigning: true,
    previousBlockhash: previous.blockhash,
    previousLastValidBlockHeight: previous.lastValidBlockHeight,
    previousBlockhashAgeMs: previous.at ? Date.now() - previous.at : null,
    previousBlockhashAcquiredAt: previous.at ? new Date(previous.at).toISOString() : null,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    blockhashAcquiredAt: new Date(tx.blockhashAcquiredAt).toISOString(),
    ageAtSignRequestMs: 0,
    feeLamportsAfterRefresh: fee,
    reviewedFeeLamports,
  });
  return { refreshed: true, feeLamports: fee };
}

// ---- Signing diagnostics (read-only; never alters a transaction, never weakens a check) ----
// Removes secrets that could appear in error text: API keys in URLs and anything shaped like a 64-byte (secret key) base58 string.
export function sanitizeText(text) {
  return String(text ?? "")
    .replace(/([?&](?:api[-_]?key|key|token|secret|auth)=)[^&\s)'"]+/gi, "$1[redacted]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/g, "[redacted-long-base58]");
}
const stackOf = (e, max = 30) => (e?.stack ? sanitizeText(String(e.stack).split("\n").slice(0, max).join("\n")) : null);

// The whole error chain (adapter wrapper -> wallet's own error), each with name, code, message and stack.
export function errorChain(err) {
  const chain = [];
  const seen = new Set();
  let cur = err;
  while (cur && typeof cur === "object" && !seen.has(cur) && chain.length < 4) {
    seen.add(cur);
    chain.push({ name: cur.name ?? null, code: cur.code ?? null, message: sanitizeText(cur.message ?? ""), stack: stackOf(cur) });
    cur = cur.error || cur.cause;
  }
  return chain;
}

// Signature slots of a transaction: which required signers have a signature, which are empty.
export function signatureSlots(tx) {
  try {
    if (isVersioned(tx)) {
      const keys = tx.message.staticAccountKeys;
      return tx.signatures.map((sig, i) => ({ publicKey: keys[i]?.toBase58?.() ?? null, state: sig.some((b) => b !== 0) ? "populated" : "empty" }));
    }
    return tx.signatures.map((x) => ({ publicKey: x.publicKey?.toBase58?.() ?? null, state: x.signature ? "populated" : "empty" }));
  } catch (err) {
    return { error: sanitizeText(err?.message) };
  }
}
// The bytes every signature must cover. (For a legacy transaction this is the compiled message with its CURRENT blockhash.)
const messageBytes = (tx) => (isVersioned(tx) ? tx.message.serialize() : tx.serializeMessage());
const sameBytes = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);

// Cryptographic verification of what the wallet returned, using web3.js's own check (ed25519 over the message bytes).
// `present` = every signature that exists is valid; `complete` = additionally none is missing.
export function verifyReturned(tx) {
  if (isVersioned(tx)) return { supported: false, note: "versioned transaction: not checked here" };
  try {
    return { supported: true, present: tx.verifySignatures(false) === true, complete: tx.verifySignatures(true) === true };
  } catch (err) {
    return { supported: true, error: sanitizeText(err?.message) };
  }
}

// ---- Message summary and comparison (read-only) ----
const b58 = (k) => k?.toBase58?.() ?? String(k);
const fnv1a = (u) => {
  let h = 0x811c9dc5;
  for (const b of u) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
};
const hexPrefix = (u, n = 16) => Buffer.from(u.slice(0, n)).toString("hex");

// What a transaction's message contains: blockhash, fee payer, account list, and every instruction (program, accounts, data
// fingerprint). Works for legacy and versioned messages; instruction accounts are resolved to public keys so that a pure
// re-ordering of the message's account list is not mistaken for a different operation.
export function summariseMessage(tx) {
  try {
    const msg = isVersioned(tx) ? tx.message : tx.compileMessage();
    const keys = msg.staticAccountKeys.map(b58);
    const label = (i) => keys[i] ?? `lookup-table-account#${i - keys.length}`;
    const instructions = msg.compiledInstructions.map((ci, index) => {
      const data = Uint8Array.from(ci.data);
      return { index, programId: label(ci.programIdIndex), accounts: ci.accountKeyIndexes.map(label), dataBytes: data.length, dataHash: fnv1a(data), dataHexPrefix: hexPrefix(data) };
    });
    let sizeBytes = null;
    try {
      sizeBytes = isVersioned(tx) ? tx.serialize().length : tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    } catch {
      sizeBytes = null;
    }
    return {
      blockhash: msg.recentBlockhash ?? null,
      feePayer: keys[0] ?? null,
      header: { ...msg.header },
      accountKeys: keys,
      lookupTables: (msg.addressTableLookups ?? []).length,
      instructions,
      sizeBytes,
    };
  } catch (err) {
    return { error: sanitizeText(err?.message || err) };
  }
}

const canon = (ix) => `${ix.programId}|${ix.accounts.join(",")}|${ix.dataBytes}:${ix.dataHash}`;
const countMap = (list) => list.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
const multisetDiff = (a, b) => {
  const out = [];
  const bc = countMap(b);
  for (const x of a) {
    if (bc.get(x) > 0) bc.set(x, bc.get(x) - 1);
    else out.push(x);
  }
  return out;
};

// Exactly what differs between the message we reviewed and the one the wallet signed. Reported, never "fixed".
export function diffMessages(before, after) {
  if (!before || !after || before.error || after.error) {
    return { comparable: false, unexpected: null, note: `couldn't compare (${before?.error || after?.error || "missing summary"})` };
  }
  const bIx = before.instructions.map(canon);
  const aIx = after.instructions.map(canon);
  const removed = multisetDiff(bIx, aIx);
  const added = multisetDiff(aIx, bIx);
  const sameInstructionSet = removed.length === 0 && added.length === 0;
  const instructionOrderChanged = sameInstructionSet && bIx.join("\n") !== aIx.join("\n");
  const keysRemoved = multisetDiff(before.accountKeys, after.accountKeys);
  const keysAdded = multisetDiff(after.accountKeys, before.accountKeys);
  const sameKeySet = keysRemoved.length === 0 && keysAdded.length === 0;
  const accountOrderChanged = sameKeySet && before.accountKeys.join(",") !== after.accountKeys.join(",");
  const changes = {
    blockhash: before.blockhash !== after.blockhash ? { before: before.blockhash, after: after.blockhash } : null,
    feePayer: before.feePayer !== after.feePayer ? { before: before.feePayer, after: after.feePayer } : null,
    header: JSON.stringify(before.header) !== JSON.stringify(after.header) ? { before: before.header, after: after.header } : null,
    instructionCount: before.instructions.length !== after.instructions.length ? { before: before.instructions.length, after: after.instructions.length } : null,
    instructionsAdded: added.length ? after.instructions.filter((ix) => added.includes(canon(ix))) : [],
    instructionsRemoved: removed.length ? before.instructions.filter((ix) => removed.includes(canon(ix))) : [],
    instructionOrderChanged,
    accountKeysAdded: keysAdded,
    accountKeysRemoved: keysRemoved,
    accountOrderChanged,
    lookupTables: before.lookupTables !== after.lookupTables ? { before: before.lookupTables, after: after.lookupTables } : null,
    sizeBytes: before.sizeBytes !== after.sizeBytes ? { before: before.sizeBytes, after: after.sizeBytes } : null,
  };
  const messageIdentical =
    !changes.blockhash && !changes.feePayer && !changes.header && sameInstructionSet && !instructionOrderChanged && sameKeySet && !accountOrderChanged && !changes.lookupTables;
  const notes = [];
  if (changes.feePayer) notes.push("FEE PAYER CHANGED");
  if (changes.blockhash) notes.push("blockhash changed");
  if (added.length) notes.push(`${added.length} instruction(s) ADDED by the wallet`);
  if (removed.length) notes.push(`${removed.length} instruction(s) REMOVED by the wallet`);
  if (instructionOrderChanged) notes.push("instruction order changed");
  if (keysAdded.length) notes.push(`${keysAdded.length} account(s) added`);
  if (keysRemoved.length) notes.push(`${keysRemoved.length} account(s) removed`);
  if (accountOrderChanged) notes.push("account list re-ordered (same accounts)");
  if (changes.header) notes.push("signer/writable header changed");
  if (changes.lookupTables) notes.push("lookup tables changed");
  return { comparable: true, messageIdentical, unexpected: !messageIdentical, notes, changes };
}

const rate = (h1, t1, h2, t2) => {
  const dt = (Date.parse(t2) - Date.parse(t1)) / 1000;
  if (h1 == null || h2 == null || !(dt > 0)) return null;
  return Math.round(((h2 - h1) / dt) * 100) / 100;
};
// Derived numbers for the report. Pure arithmetic on what was recorded; idempotent.
export function finalizeTimeline(tl) {
  const d = {};
  if (tl.signingRequestedAt && tl.signedAt) d.signRequestToSignedMs = Date.parse(tl.signedAt) - Date.parse(tl.signingRequestedAt);
  // Block production rate from two independent pairs of (height, time):
  const viaHeights = rate(tl.heightAtSignRequest, tl.heightAtSignRequestAt, tl.heightAtSubmit, tl.heightAtSubmitAt);
  const viaBlockhashes = tl.refreshedBeforeSigning ? rate(tl.previousLastValidBlockHeight, tl.previousBlockhashAcquiredAt, tl.lastValidBlockHeight, tl.blockhashAcquiredAt) : null;
  d.blocksPerSecond = { fromHeightReadings: viaHeights, fromBlockhashRefresh: viaBlockhashes };
  const r = viaHeights ?? viaBlockhashes;
  d.estimatedBlockhashLifetimeSeconds = r ? Math.round((150 / r) * 10) / 10 : null; // a blockhash is valid for 150 blocks
  if (tl.lastValidBlockHeight != null && tl.heightAtSignRequest != null) d.blocksLeftAtSignRequest = tl.lastValidBlockHeight - tl.heightAtSignRequest;
  if (tl.lastValidBlockHeight != null && tl.heightAtSubmit != null) d.blocksPastExpiryAtSubmit = tl.heightAtSubmit - tl.lastValidBlockHeight;
  if (tl.signedAt && tl.submissionErrorAt) d.signedToSubmissionErrorMs = Date.parse(tl.submissionErrorAt) - Date.parse(tl.signedAt);
  if (tl.submissionErrorAt && tl.heightAtSubmitAt) d.submissionErrorToHeightReadingMs = Date.parse(tl.heightAtSubmitAt) - Date.parse(tl.submissionErrorAt);
  tl.derived = d;
  return d;
}
const attemptRecord = (method, err) => ({
  method,
  code: err?.error?.code ?? err?.code ?? null,
  name: err?.name ?? null,
  message: err?.error?.message || err?.message || null,
  chain: errorChain(err),
});

async function signSendConfirmInner({ connection, transaction, signTransaction, sendTransaction, onStage, onSubmitted, method, timeline: tl = {}, refreshBlockhash = false, reviewedFeeLamports = null, enforceIntegrity = false, expectedBudget = null, maxFeeLamports = null, onBeforeSend = null, confirmTimeoutMs = 90000 }) {
  const useSignAndSend = method === "signAndSend";
  if (useSignAndSend ? typeof sendTransaction !== "function" : typeof signTransaction !== "function") {
    throw new StageError("signing", "Your wallet can't sign transactions this way. Reconnect Phantom and try again.", {
      submitted: false,
    });
  }

  // Opt-in (Devnet legacy pool transactions): a fresh blockhash immediately before the wallet opens. Done before the
  // staleness check and before signing; the signed transaction is never modified.
  if (refreshBlockhash) {
    const r = await refreshLegacyBlockhash(connection, transaction, { reviewedFeeLamports, timeline: tl });
    if (!r.refreshed) tl.refreshedBeforeSigning = false, tl.refreshSkippedBecause = r.reason;
  }

  // Never hand a stale transaction to the wallet: if its blockhash is already expired, nothing is
  // requested from the wallet and the caller must rebuild.
  const blockhash = messageOf(transaction).recentBlockhash;
  const fresh = await connection.isBlockhashValid(blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
  if (fresh === false) {
    throw new StageError("prepare", "The transaction's blockhash expired before it was signed. Nothing was sent. Rebuild and try again.", {
      submitted: false,
      staleBlockhash: true,
    });
  }

  // Strict mode (Devnet legacy pool creation with BALNEX-owned compute budget): what the wallet is about to be asked to
  // sign must be exactly what was reviewed, and the wallet must hand back exactly that. Anything else is rejected.
  if (enforceIntegrity) {
    tl.integrityEnforced = true;
    if (useSignAndSend) {
      throw new StageError("signing", "Strict transaction checking needs the sign-then-send route; sign-and-send can't be verified. Nothing was sent.", { submitted: false, integrityViolation: true });
    }
    let fee;
    try {
      fee = describeFee(transaction);
    } catch (err) {
      throw new StageError("prepare", `Couldn't verify the transaction's fee before signing (${sanitizeText(err?.message)}). Nothing was sent.`, { submitted: false, integrityViolation: true });
    }
    tl.reviewedFee = { baseFee: fee.baseFee, priorityFee: fee.priorityFee, total: fee.total, computeUnitLimit: fee.limit, microLamportsPerUnit: fee.microLamports };
    // Exactly [SetComputeUnitPrice at index 0, SetComputeUnitLimit at index 1], with the reviewed values.
    const budgetOk = !expectedBudget || (fee.limit === expectedBudget.units && fee.microLamports === expectedBudget.microLamports && fee.budgetInstructionCount === 2 && hasExactPriceThenLimit(fee));
    if (maxFeeLamports != null && fee.total > maxFeeLamports) {
      throw new StageError("prepare", `The network fee (${fee.total} lamports) is above BALNEX's ${maxFeeLamports}-lamport safety ceiling. The wallet was not opened and nothing was sent.`, { submitted: false, integrityViolation: true, feeCapExceeded: true });
    }
    if (!budgetOk || (reviewedFeeLamports != null && fee.total !== reviewedFeeLamports)) {
      throw new StageError("prepare", "The transaction's fee or compute budget no longer matches what you reviewed. Nothing was sent. Rebuild and review again.", { submitted: false, integrityViolation: true });
    }
  }

  const hSign = await readHeight(connection);
  tl.heightAtSignRequest = hSign.height;
  tl.heightAtSignRequestAt = hSign.at;
  tl.heightAtSignRequestRttMs = hSign.rttMs;
  const attempts = [];
  let signature = null;
  let signed = null;

  if (!useSignAndSend) {
    onStage?.("signing");
    // Evidence captured around the ONE wallet request. All of it is read-only.
    let bytesBefore = null;
    try {
      bytesBefore = Uint8Array.from(messageBytes(transaction));
    } catch (err) {
      tl.messageBeforeError = sanitizeText(err?.message);
    }
    const requiredBefore = signatureSlots(transaction);
    tl.reviewedMessage = summariseMessage(transaction);
    const requestedAtMs = Date.now();
    tl.signingRequestedAt = new Date(requestedAtMs).toISOString();
    tl.requiredSigners = Array.isArray(requiredBefore) ? requiredBefore.map((x) => x.publicKey) : null;
    tl.signatureSlotsBefore = requiredBefore;
    tl.walletReturned = null; // null until the wallet call settles
    try {
      signed = await signTransaction(transaction);
      tl.walletReturned = true;
    } catch (err) {
      tl.walletReturned = false;
      tl.walletThrewBeforeReturning = true;
      tl.signatureSlotsAfterError = signatureSlots(transaction); // did the wallet touch our object before throwing?
      try {
        tl.messageUnchangedAfterError = sameBytes(bytesBefore, messageBytes(transaction));
      } catch {
        tl.messageUnchangedAfterError = null;
      }
      tl.walletErrorChain = errorChain(err);
      tl.failedWhere = "inside the wallet's signTransaction call (adapter or wallet app), before any BALNEX serialization";
      tl.requestToFailureMs = Date.now() - Date.parse(tl.signingRequestedAt);
      tl.signedAt = null;

      console.error("Wallet signTransaction error:", err);
      attempts.push(attemptRecord("signTransaction", err));
      if (isUserReject(err)) {
        throw new StageError("signing", "You cancelled the request in your wallet.", { submitted: false, attempts, cause: err });
      }
      // One request only. No automatic second wallet request after -32603.
      throw new StageError(
        "signing",
        isPhantomInternal(err)
          ? "Phantom returned its internal error (-32603) while signing. Nothing was submitted. See Technical details."
          : attempts[0].message || "The wallet didn't sign the transaction.",
        { submitted: false, attempts, phantomInternal: isPhantomInternal(err), cause: err, walletCode: err?.error?.code ?? err?.code ?? null }
      );
    }
    const signedAtMs = Date.now();
    tl.signedAt = new Date(signedAtMs).toISOString();
    tl.msFromSignRequestToSigned = signedAtMs - requestedAtMs; // the real wait inside the wallet
    tl.signedMessage = summariseMessage(signed);
    tl.signedMessageDiff = diffMessages(tl.reviewedMessage, tl.signedMessage);
    if (tl.signedMessageDiff.unexpected) {
      // Flagged, never silently accepted or "corrected": the transaction flow itself is unchanged.
      console.warn("BALNEX: the wallet returned a message that differs from the one that was reviewed:", tl.signedMessageDiff.notes);
    }
    tl.returnedSameObject = signed === transaction;
    tl.returnedKind = isVersioned(signed) ? "versioned" : signed && typeof signed.serializeMessage === "function" ? "legacy" : typeof signed;
    tl.signatureSlotsAfter = signatureSlots(signed);
    tl.signatureVerification = verifyReturned(signed);
    try {
      const afterBytes = messageBytes(signed);
      tl.messageUnchangedBySigning = sameBytes(bytesBefore, afterBytes);
      tl.blockhashAfterSigning = isVersioned(signed) ? signed.message.recentBlockhash : signed.recentBlockhash;
      tl.feePayerAfterSigning = (isVersioned(signed) ? signed.message.staticAccountKeys[0] : signed.feePayer)?.toBase58?.() ?? null;
    } catch (err) {
      tl.messageUnchangedBySigning = null;
      tl.messageAfterError = sanitizeText(err?.message);
    }
    if (enforceIntegrity) {
      // Strict: byte-identical message, same instructions/accounts/fee payer, same fee. Unknown counts as a failure.
      let feeAfter = null;
      try {
        feeAfter = describeFee(signed);
      } catch {
        feeAfter = null;
      }
      if (maxFeeLamports != null && feeAfter && feeAfter.total > maxFeeLamports) {
        tl.integrityCheck = { passed: false, feeAfterSigning: feeAfter.total, feeCapLamports: maxFeeLamports, notes: ["fee above the safety ceiling after signing"] };
        throw new StageError("signing", `The signed transaction's fee (${feeAfter.total} lamports) is above BALNEX's ${maxFeeLamports}-lamport safety ceiling. BALNEX rejected it and sent nothing.`, { submitted: false, integrityViolation: true, feeCapExceeded: true });
      }
      const same = tl.messageUnchangedBySigning === true && tl.signedMessageDiff?.messageIdentical === true && feeAfter?.total === tl.reviewedFee?.total;
      tl.integrityCheck = { passed: same, messageBytesIdentical: tl.messageUnchangedBySigning, diffIdentical: tl.signedMessageDiff?.messageIdentical ?? null, feeAfterSigning: feeAfter?.total ?? null, notes: tl.signedMessageDiff?.notes ?? [] };
      if (!same) {
        throw new StageError(
          "signing",
          `Your wallet changed the transaction after you reviewed it (${(tl.signedMessageDiff?.notes ?? []).join("; ") || "it could not be verified"}). BALNEX rejected it and sent nothing.`,
          { submitted: false, integrityViolation: true, integrityNotes: tl.signedMessageDiff?.notes ?? [] }
        );
      }
    }
    if (enforceIntegrity) {
      // The wallet may have been open for a long time. If the blockhash died meanwhile, stop BEFORE anything leaves this
      // device: the user must start again explicitly (rebuild, review, sign). Nothing is rebuilt or signed automatically.
      const stillValid = await connection.isBlockhashValid(blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
      const nowHeight = await readHeight(connection);
      const lastValid = tl.lastValidBlockHeight ?? transaction.lastValidBlockHeight ?? null;
      tl.blockhashValidAfterSigning = stillValid;
      if (stillValid === false || (lastValid != null && nowHeight.height != null && nowHeight.height > lastValid)) {
        throw new StageError("signing", "The blockhash expired while your wallet was open. Nothing was sent and nothing will be re-sent. Review again to build a fresh transaction, then sign again.", { submitted: false, staleAfterSigning: true, requiresUserAction: true });
      }
    }
    onStage?.("submitting");
    tl.submitStartedAt = new Date().toISOString();
    // Recovery pointer FIRST: the transaction's signature is known from the signed bytes, so it is saved (and must be readable
    // back) before anything is broadcast. If it can't be saved, nothing is broadcast.
    let preSignature = null;
    if (typeof onBeforeSend === "function") {
      try {
        preSignature = signatureOf(signed);
        if (!preSignature) throw new Error("the signed transaction has no signature");
        tl.preSendSignature = preSignature;
        await onBeforeSend({ signature: preSignature, blockhash, lastValidBlockHeight: tl.lastValidBlockHeight ?? transaction.lastValidBlockHeight ?? null });
      } catch (err) {
        throw new StageError("submission", `BALNEX couldn't save its recovery record, so nothing was sent (${sanitizeText(err?.message || err)}).`, { submitted: false, recoveryRecordFailed: true, cause: err });
      }
    }
    try {
      signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 5,
      });
    } catch (err) {
      tl.submissionErrorAt = new Date().toISOString();
      console.error("Submission error:", err);
      let logs = err?.logs ?? null;
      if (!logs && typeof err?.getLogs === "function") {
        logs = await err.getLogs(connection).catch(() => null);
      }
      tl.logsFetchedAt = new Date().toISOString();
      const hSub = await readHeight(connection);
      tl.heightAtSubmit = hSub.height;
      tl.heightAtSubmitAt = hSub.at;
      tl.heightAtSubmitRttMs = hSub.rttMs;
      let blockhashFailure = null;
      if (/blockhash not found/i.test(`${err?.message || ""} ${(logs || []).join(" ")}`)) {
        blockhashFailure = await classifyBlockhashFailure(connection, tl);
        tl.blockhashFailure = blockhashFailure;
      }
      if (preSignature && isAmbiguousSendError(err, logs)) {
        // The node may or may not have received it. Never rebuild or send again: the same signature is checked on-chain below.
        tl.ambiguousSend = { message: sanitizeText(err?.message || err), at: new Date().toISOString() };
        signature = preSignature;
      } else {
        throw new StageError(
          "submission",
          `${err?.message || "The network rejected the transaction."} ${blockhashFailure ? BLOCKHASH_TEXT[blockhashFailure] : ""} ${lastLogLine(logs)}`.replace(/\s+/g, " ").trim(),
          { submitted: false, logs, attempts, cause: err, blockhashFailure }
        );
      }
    }
    if (preSignature && signature !== preSignature) {
      throw new StageError("submission", "The network returned a different transaction signature than the one BALNEX computed. Treat the attempt as unverified and do not create another pool.", { submitted: true, signature, expectedSignature: preSignature, landed: "unknown", attempts });
    }
  } else {
    onStage?.("signing-alt");
    try {
      signature = await sendTransaction(transaction, connection, {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 5,
      });
    } catch (err) {
      console.error("Wallet sendTransaction error:", err);
      attempts.push(attemptRecord("signAndSendTransaction", err));
      if (isUserReject(err)) {
        throw new StageError("signing", "You cancelled the request in your wallet.", { submitted: false, attempts, cause: err });
      }
      const inner = err?.error || err;
      throw new StageError(
        "signing",
        isPhantomInternal(err)
          ? "Phantom returned its internal error (-32603) on sign-and-send. Nothing was confirmed as submitted. See Technical details."
          : `The wallet couldn't sign and send: ${inner?.message || err}`,
        { submitted: false, attempts, phantomInternal: isPhantomInternal(err), cause: err, walletCode: inner?.code ?? null }
      );
    }
  }

  // Lets callers record the signature immediately, before waiting for confirmation.
  try {
    onSubmitted?.(signature, blockhash);
  } catch (hookErr) {
    console.warn("onSubmitted hook failed:", hookErr);
  }

  onStage?.("confirming");
  let result;
  try {
    result = await waitForSignature(connection, signature, blockhash, confirmTimeoutMs);
  } catch (err) {
    console.error("Confirmation error:", err);
    throw new StageError("confirmation", `Couldn't check the transaction status: ${err?.message || err}`, {
      submitted: true,
      signature,
      landed: "unknown",
      attempts,
      cause: err,
    });
  }

  if (result.state === "failed") {
    const extra = await fetchFailureDetails(connection, signature);
    const parsed = parseTxError(result.status.err);
    throw new StageError(
      "confirmation",
      `On-chain failure${parsed.programError ? ` (${parsed.programError})` : ""}. ${lastLogLine(extra.logs)}`.trim(),
      { submitted: true, signature, landed: "failed", status: result.status, logs: extra.logs, rpc: { err: result.status.err }, attempts, ...parsed }
    );
  }

  if (result.state !== "confirmed") {
    throw new StageError(
      "confirmation",
      result.state === "expired"
        ? "The transaction expired before the network confirmed it."
        : "The network hasn't confirmed the transaction yet.",
      { submitted: true, signature, landed: "unknown", status: result.status, attempts }
    );
  }

  finalizeTimeline(tl);
  return { signature, status: result.status, timeline: tl };
}

// Confirms the pool account really exists on-chain and belongs to the CPMM program.
export async function verifyPoolAccount(connection, poolId, programId, signature) {
  const account = await connection.getAccountInfo(new PublicKey(poolId), "confirmed");
  if (!account) {
    throw new StageError("verification", "The transaction confirmed, but no pool account exists at the expected address.", {
      submitted: true,
      signature,
    });
  }
  if (programId && !account.owner.equals(new PublicKey(programId))) {
    throw new StageError("verification", "An account exists at the pool address, but it isn't owned by the Raydium CPMM program.", {
      submitted: true,
      signature,
    });
  }
  return true;
}

// Turns any thrown value into the user message + diagnostics pair used by the UI.
export function toFailure(err) {
  const stageError =
    err instanceof StageError
      ? err
      : new StageError("unknown", err?.message || String(err) || "Unknown error.", { submitted: null, cause: err });
  console.error("[BALNEX] transaction failure", describeError(stageError), err);
  return { info: userMessage(stageError), diag: describeError(stageError) };
}

// ---- Pre-send recovery, ambiguous send errors, strong pool verification ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function encodeBase58(bytes) {
  const input = Uint8Array.from(bytes);
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros += 1;
  const digits = [];
  for (let i = zeros; i < input.length; i += 1) {
    let carry = input[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => B58[d]).join("");
}
// The transaction id: the first signature of the signed transaction, base58. Known before anything is broadcast.
export function signatureOf(signed) {
  const sig = signed?.signature ?? signed?.signatures?.[0]?.signature ?? null;
  return sig && sig.length === 64 && Array.from(sig).some((b) => b !== 0) ? encodeBase58(sig) : null;
}
// A send error that PROVES the node refused the transaction (it never entered the network) versus one that doesn't say
// (timeout, dropped connection, rate limit, 5xx, ...). Only the second kind is reconciled by signature; both keep the record.
export function isAmbiguousSendError(err, logs = null) {
  const text = `${err?.message || ""} ${err?.error?.message || ""} ${(logs || []).join(" ")}`;
  if (Array.isArray(logs) && logs.length > 0) return false;
  if (/simulation failed|blockhash not found|insufficient (funds|lamports)|attempt to debit|custom program error|invalid account|signature verification|too large/i.test(text)) return false;
  return true;
}

// What a CPMM "initialize" instruction fixes about the pool, read from the reviewed transaction's own accounts
// (account order: 0 creator, 1 AMM config, 2 pool authority, 3 pool state, 4 mint A, 5 mint B, 6 LP mint, 10 vault A, 11 vault B).
export function expectedPoolFromInstructions(instructions, programId) {
  const ix = (instructions || []).find((i) => b58(i.programId) === programId && (i.keys || []).length >= 12);
  if (!ix) return null;
  const k = (n) => b58(ix.keys[n].pubkey);
  return { creator: k(0), config: k(1), authority: k(2), poolId: k(3), mintA: k(4), mintB: k(5), lpMint: k(6), vaultA: k(10), vaultB: k(11) };
}

// Strong check that a pool really exists and is what was reviewed. Throws StageError("verification") otherwise
// (details.mismatch = true for a definite mismatch, false for "couldn't read it"). Reads only; never sends anything.
//   program ownership, pool state fields (creator, mints, LP mint, both vaults), each vault's mint/owner/balance,
//   LP supply (> 0 in the state and on the LP mint), reserves (> 0), and the deposit match (reported, not required).
export async function verifyPoolStrong({ connection, programId, expected, decodePool, signature = null, attempts = 3, delayMs = 1500 }) {
  const bad = (message, extra = {}) => new StageError("verification", message, { submitted: true, signature, mismatch: true, ...extra });
  const unreadable = (message, cause) => new StageError("verification", message, { submitted: true, signature, mismatch: false, cause });
  if (!expected?.poolId || !expected?.config || !expected?.vaultA || !expected?.vaultB || !expected?.lpMint || !expected?.mintA || !expected?.mintB || typeof decodePool !== "function") {
    throw unreadable("The expected pool details are incomplete, so the pool can't be verified. The lifecycle was not advanced.");
  }
  let account = null;
  for (let i = 0; i < attempts && !account; i += 1) {
    try {
      account = await connection.getAccountInfo(new PublicKey(expected.poolId), "confirmed");
    } catch (err) {
      if (i === attempts - 1) throw unreadable(`Couldn't read the pool account (${sanitizeText(err?.message || err)}).`, err);
    }
    if (!account && i < attempts - 1) await sleep(delayMs);
  }
  if (!account) throw unreadable("The transaction confirmed, but the pool account isn't visible yet. The lifecycle was not advanced; recheck in a moment.");
  if (b58(account.owner) !== programId) throw bad("An account exists at the pool address, but it isn't owned by the Raydium CPMM program.");
  let state;
  try {
    state = decodePool(account.data);
  } catch (err) {
    throw bad(`The pool account can't be decoded (${sanitizeText(err?.message || err)}).`);
  }
  if (!state) throw bad("The pool account is too short to be a Raydium CPMM pool.");
  const same = (a, b) => b58(a) === b58(b);
  if (expected.creator && !same(state.creator, expected.creator)) throw bad("The pool's creator isn't the wallet that signed.");
  if (!same(state.config, expected.config)) throw bad("The pool uses a different AMM config than the one that was reviewed.");
  if (!same(state.mintA, expected.mintA) || !same(state.mintB, expected.mintB)) throw bad("The pool's token mints aren't the reviewed pair.");
  if (expected.tokenMint && expected.wsolMint) {
    const mints = [b58(state.mintA), b58(state.mintB)];
    if (!(mints.includes(expected.tokenMint) && mints.includes(expected.wsolMint))) throw bad("The pool isn't the Token/SOL pair that was reviewed.");
  }
  if (!same(state.lpMint, expected.lpMint)) throw bad("The pool's LP mint isn't the reviewed one.");
  if (!same(state.vaultA, expected.vaultA) || !same(state.vaultB, expected.vaultB)) throw bad("The pool's vault addresses aren't the reviewed ones.");

  const readVault = async (address, mint) => {
    let info;
    try {
      info = (await connection.getParsedAccountInfo(new PublicKey(address), "confirmed"))?.value?.data?.parsed?.info;
    } catch (err) {
      throw unreadable(`Couldn't read a pool vault (${sanitizeText(err?.message || err)}).`, err);
    }
    if (!info) throw bad("A pool vault isn't a readable token account.");
    if (info.mint !== mint) throw bad("A pool vault holds a different token than expected.");
    if (expected.authority && info.owner !== expected.authority) throw bad("A pool vault isn't owned by the pool authority.");
    return BigInt(info.tokenAmount?.amount ?? 0);
  };
  const reserveA = await readVault(expected.vaultA, expected.mintA);
  const reserveB = await readVault(expected.vaultB, expected.mintB);
  if (!(reserveA > 0n && reserveB > 0n)) throw bad("The pool has an empty reserve, so it isn't initialised with liquidity.");

  let supply;
  try {
    supply = BigInt((await connection.getTokenSupply(new PublicKey(expected.lpMint), "confirmed"))?.value?.amount ?? 0);
  } catch (err) {
    throw unreadable(`Couldn't read the LP supply (${sanitizeText(err?.message || err)}).`, err);
  }
  if (!(supply > 0n) || !(BigInt(state.lpSupplyRaw ?? 0) > 0n)) throw bad("The pool has no LP supply, so liquidity wasn't minted.");

  const solIsA = expected.wsolMint ? expected.mintA === expected.wsolMint : null;
  const depositMatch = expected.solRaw != null && expected.tokenRaw != null && solIsA != null
    ? (solIsA ? reserveA === BigInt(expected.solRaw) && reserveB === BigInt(expected.tokenRaw) : reserveB === BigInt(expected.solRaw) && reserveA === BigInt(expected.tokenRaw))
    : null;
  return { ok: true, reserveA: String(reserveA), reserveB: String(reserveB), lpSupply: String(supply), depositMatch };
}

// ---------------------------------------------------------------------------------------------------------------------
// SIGN-ONLY DIAGNOSTIC for the real pool transaction. Asks the wallet for ONE signature and verifies what comes back.
// This function has no way to put a transaction on the network: it takes no network-write function as a parameter, never
// reads one from `connection`, and the source test fails if any such word appears in this function. It must stay the LAST
// function in this file (the test reads from here to the end of the file). It returns a report and never throws for an
// expected failure; the signed transaction is not returned, kept or serialized.
export async function signOnlyVerify({ connection, transaction, signTransaction, expectedBudget, reviewedFeeLamports, maxFeeLamports, refreshBlockhash = true, onStage }) {
  const report = {
    mode: "sign-only",
    ok: false,
    broadcastAttempted: false,
    phantomSigned: false,
    messageByteIdentical: null,
    originalInstructionCount: null,
    signedInstructionCount: null,
    expectedFeeLamports: reviewedFeeLamports ?? null,
    actualFeeLamports: null,
    feeCeilingLamports: maxFeeLamports ?? null,
    feeCeilingPassedBeforeSigning: null,
    feeCeilingPassedAfterSigning: null,
    validSignatureReturned: null,
    blockhashStillValidAfterSigning: null,
    failure: null,
  };
  const fail = (kind, message) => {
    report.failure = { kind, message };
    return report;
  };
  try {
    if (typeof signTransaction !== "function") return fail("wallet-unsupported", "Your wallet can't sign transactions this way. Nothing was asked of it.");
    if (!expectedBudget || !Number.isInteger(maxFeeLamports) || !Number.isInteger(reviewedFeeLamports)) {
      return fail("not-configured", "The reviewed budget, fee and fee ceiling are all required. Nothing was asked of the wallet.");
    }
    if (isVersioned(transaction)) return fail("not-legacy", "Only the legacy Devnet pool transaction can be checked this way. Nothing was asked of the wallet.");
    if (transaction.signatures?.some((x) => x.signature)) return fail("already-signed", "The transaction already carries a signature. Nothing was asked of the wallet.");

    if (refreshBlockhash) await refreshLegacyBlockhash(connection, transaction, { reviewedFeeLamports, timeline: report });

    const blockhash = messageOf(transaction).recentBlockhash;
    const fresh = await connection.isBlockhashValid(blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
    if (fresh === false) return fail("blockhash-expired-before-signing", "The blockhash expired before the wallet was asked. Nothing was asked of the wallet and nothing will be retried automatically.");

    // Before the wallet opens: exact layout, reviewed values, reviewed fee, absolute ceiling.
    const fee = describeFee(transaction);
    report.expectedFeeLamports = fee.total;
    report.feeCeilingPassedBeforeSigning = fee.total <= maxFeeLamports;
    const layoutOk = fee.limit === expectedBudget.units && fee.microLamports === expectedBudget.microLamports && fee.budgetInstructionCount === 2 && hasExactPriceThenLimit(fee);
    if (!layoutOk) return fail("budget-layout", "The transaction doesn't contain exactly SetComputeUnitPrice then SetComputeUnitLimit with the reviewed values. Nothing was asked of the wallet.");
    if (!report.feeCeilingPassedBeforeSigning) return fail("fee-ceiling-before-signing", `The network fee (${fee.total} lamports) is above the ${maxFeeLamports}-lamport ceiling. Nothing was asked of the wallet.`);
    if (fee.total !== reviewedFeeLamports) return fail("fee-changed", "The fee no longer matches the reviewed fee. Nothing was asked of the wallet.");

    const reviewed = summariseMessage(transaction);
    const bytesBefore = Uint8Array.from(messageBytes(transaction));
    report.originalInstructionCount = reviewed.instructions?.length ?? null;
    report.reviewedInstructions = reviewed.instructions;
    report.reviewedFee = { baseFee: fee.baseFee, priorityFee: fee.priorityFee, total: fee.total, computeUnitLimit: fee.limit, microLamportsPerUnit: fee.microLamports };
    report.blockhash = blockhash;

    const askWallet = signTransaction; // own name, so the Create Pool call-site guards keep counting only Create Pool's request
    onStage?.("signing");
    report.signRequestedAt = new Date().toISOString();
    let signed;
    try {
      signed = await askWallet(transaction); // the ONE wallet request of this diagnostic; never repeated
    } catch (err) {
      report.walletError = { code: err?.error?.code ?? err?.code ?? null, message: sanitizeText(err?.error?.message || err?.message || String(err)) };
      return fail(isUserReject(err) ? "rejected" : "wallet-error", isUserReject(err) ? "You cancelled the request in your wallet. Nothing was signed." : "The wallet didn't sign the transaction.");
    }
    report.signedAt = new Date().toISOString();
    report.phantomSigned = !!signed;
    if (!signed || isVersioned(signed) || typeof signed.serializeMessage !== "function") return fail("unreadable-result", "The wallet returned something BALNEX can't verify, so it was rejected.");

    const returned = summariseMessage(signed);
    const diff = diffMessages(reviewed, returned);
    const bytesAfter = Uint8Array.from(messageBytes(signed));
    report.signedInstructionCount = returned.instructions?.length ?? null;
    report.signedInstructions = returned.instructions;
    report.messageByteIdentical = sameBytes(bytesBefore, bytesAfter);
    report.diff = diff;
    const feeAfter = describeFee(signed);
    report.actualFeeLamports = feeAfter.total;
    report.signedFee = { baseFee: feeAfter.baseFee, priorityFee: feeAfter.priorityFee, total: feeAfter.total, computeUnitLimit: feeAfter.limit, microLamportsPerUnit: feeAfter.microLamports };
    report.feeCeilingPassedAfterSigning = feeAfter.total <= maxFeeLamports;
    const sig = verifyReturned(signed);
    report.signatureCheck = sig;
    report.validSignatureReturned = sig.supported === true && sig.present === true && sig.complete === true;
    report.signatureSlots = signatureSlots(signed);

    if (!report.feeCeilingPassedAfterSigning) return fail("fee-ceiling-after-signing", `The signed transaction's fee (${feeAfter.total} lamports) is above the ${maxFeeLamports}-lamport ceiling. Rejected.`);
    if (!report.messageByteIdentical || diff.messageIdentical !== true || feeAfter.total !== fee.total) {
      return fail("message-changed", `The wallet changed the transaction after review (${(diff.notes ?? []).join("; ") || "it could not be verified"}). Rejected.`);
    }
    if (!report.validSignatureReturned) return fail("invalid-signature", "The wallet's signature is missing or does not verify against the reviewed message. Rejected.");

    const stillValid = await connection.isBlockhashValid(messageOf(signed).recentBlockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
    report.blockhashStillValidAfterSigning = stillValid;
    if (stillValid === false) return fail("blockhash-expired-after-signing", "The blockhash expired while the wallet was open. Stopped; nothing is retried automatically.");

    report.ok = true;
    return report;
  } catch (err) {
    return fail("error", sanitizeText(err?.message || String(err)));
  }
}
