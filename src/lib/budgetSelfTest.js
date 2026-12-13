import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { assertExpectedNetwork } from "./network";
import { isUserRejection } from "./tokenCreation";
import { beginTxActivity } from "./txActivity";
import { restrictConnection } from "./walletSelfTest";
import { COMPUTE_BUDGET_PROGRAM_ID, budgetInstructionSpecs, feeFromMessage } from "./computeBudget";

// Phantom compute-budget DIAGNOSTIC. It asks the connected wallet to SIGN (never send) a harmless 1-lamport self-transfer
// in three variants, to learn what Phantom does to a transaction that already carries BALNEX's compute-unit LIMIT:
//   A  limit only                      (reproduces the failed Create Pool: Phantom added a price instruction)
//   B  explicit price 0 + limit        (does an explicit zero price stop Phantom adding its own?)
//   C  explicit price 1 µ-lamport + limit
// For each, the signed message is compared byte for byte with the reviewed one and every instruction is decoded.
//
// SAFETY, enforced in code (tests/budgetSelfTest.test.mjs):
//  1. Devnet only. Refused on any other cluster, and the RPC's genesis hash must match (assertExpectedNetwork).
//  2. The only wallet method used is the `signTransaction` handed in. Nothing here can broadcast, simulate or confirm:
//     the RPC is restricted to read-only lookups, and signed transactions are discarded after being decoded.
//  3. Before the wallet is asked, the compiled message must be EXACTLY: [price,] limit, one System transfer of 1 lamport
//     from the wallet to itself, wallet the only signer. The BALNEX-built priority fee must also be within the cap;
//     above it the wallet is not asked.
// This is a diagnostic. It does not change how Create Pool builds or checks transactions.

export const TEST_LIMIT_UNITS = 104630; // the compute limit of the failed desktop Create Pool, so the fee maths compare directly
export const TEST_FEE_CAP_LAMPORTS = 10000; // the proposed cap on a BALNEX-built priority fee (diagnostic gate only)
export const VARIANTS = [
  { id: "limit-only", label: "A: limit only", price: null },
  { id: "limit-price-0", label: "B: explicit price 0 + limit", price: 0 },
  { id: "limit-price-1", label: "C: explicit price 1 micro-lamport + limit", price: 1 },
];
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TRANSFER_1_LAMPORT = [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
const keyText = (k) => k?.toBase58?.() ?? String(k);
const hex = (d) => Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// Every instruction of a compiled message in plain words.
export function decodeInstructions(message) {
  const keys = (message.staticAccountKeys ?? message.accountKeys ?? []).map(keyText);
  return (message.compiledInstructions ?? []).map((ix, index) => {
    const program = keys[ix.programIdIndex];
    const data = Uint8Array.from(ix.data);
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let kind = "other";
    let detail = null;
    if (program === COMPUTE_BUDGET_PROGRAM_ID) {
      if (data[0] === 3 && data.length >= 9) {
        kind = "SetComputeUnitPrice";
        detail = { microLamportsPerUnit: dv.getBigUint64(1, true).toString() };
      } else if (data[0] === 2 && data.length >= 5) {
        kind = "SetComputeUnitLimit";
        detail = { units: dv.getUint32(1, true) };
      } else kind = `ComputeBudget (tag ${data[0]})`;
    } else if (program === SYSTEM_PROGRAM && bytesEqual(Array.from(data), TRANSFER_1_LAMPORT)) {
      kind = "System transfer";
      detail = { lamports: "1", from: keys[ix.accountKeyIndexes?.[0]] ?? null, to: keys[ix.accountKeyIndexes?.[1]] ?? null };
    }
    return { index, program, kind, detail, dataHex: hex(data) };
  });
}

// Throws (with .blocked = true) when the BALNEX-built priority fee is above the cap. Checked BEFORE the wallet is asked.
export function assertWithinFeeCap(message, capLamports = TEST_FEE_CAP_LAMPORTS) {
  const fee = feeFromMessage(message);
  if (fee.priorityFee > capLamports) {
    throw Object.assign(new Error(`Safety check refused to ask the wallet: the priority fee ${fee.priorityFee} lamports is above the ${capLamports}-lamport cap.`), { blocked: true });
  }
  return fee;
}

// Throws (with .blocked = true) unless the message is exactly the expected test message for this variant.
export function assertBudgetTestMessage(tx, publicKey, variant) {
  const block = (why) => {
    throw Object.assign(new Error(`Safety check refused to ask the wallet: ${why}`), { blocked: true });
  };
  const message = tx?.message;
  if (!message || tx.version !== "legacy") block("the test must be one legacy message");
  if (message.header?.numRequiredSignatures !== 1) block("more than one signer is required");
  const wallet = keyText(publicKey);
  const keys = (message.staticAccountKeys ?? []).map(keyText);
  if (keys[0] !== wallet) block("the connected wallet is not the fee payer");
  if ((message.addressTableLookups ?? []).length) block("a lookup table is not allowed here");
  const expected = [];
  if (variant.price !== null) expected.push({ kind: "SetComputeUnitPrice", detail: { microLamportsPerUnit: String(variant.price) } });
  expected.push({ kind: "SetComputeUnitLimit", detail: { units: TEST_LIMIT_UNITS } });
  expected.push({ kind: "System transfer" });
  const actual = decodeInstructions(message);
  if (actual.length !== expected.length) block(`expected ${expected.length} instructions, found ${actual.length}`);
  expected.forEach((e, i) => {
    if (actual[i].kind !== e.kind) block(`instruction ${i} should be ${e.kind} but is ${actual[i].kind}`);
    if (e.detail && JSON.stringify(actual[i].detail) !== JSON.stringify(e.detail)) block(`instruction ${i} has unexpected values`);
  });
  const transfer = actual[actual.length - 1].detail;
  if (transfer.from !== wallet || transfer.to !== wallet) block("the transfer is not from the connected wallet to itself");
  return `${variant.label}: ${actual.map((a) => a.kind).join(" + ")}`;
}

// A frozen copy of the reviewed message (bytes, decoded instructions, fee) taken BEFORE the wallet is asked, so a wallet
// that edits the transaction object in place can't change what it is compared against.
export function snapshotMessage(message) {
  return { bytes: Uint8Array.from(message.serialize()), instructions: decodeInstructions(message), fee: feeFromMessage(message) };
}

// Reviewed snapshot vs the message the wallet returned. Pure.
export function compareReviewedAndSigned({ reviewed, signedBytes, signed }) {
  const reviewedBytes = reviewed.bytes;
  const before = reviewed.instructions;
  const after = decodeInstructions(signed);
  const sig = (i) => `${i.program}|${i.dataHex}`;
  const beforeSigs = before.map(sig);
  const afterSigs = after.map(sig);
  const added = after.filter((i) => !beforeSigs.includes(sig(i)));
  const removed = before.filter((i) => !afterSigs.includes(sig(i)));
  const byteIdentical = Boolean(reviewedBytes && signedBytes) && bytesEqual(Array.from(reviewedBytes), Array.from(signedBytes));
  const feeBefore = reviewed.fee;
  const feeAfter = feeFromMessage(signed);
  const injectedPrice = added.find((i) => i.kind === "SetComputeUnitPrice") ?? null;
  const outcome = byteIdentical ? "unchanged" : injectedPrice ? "wallet-added-price" : added.length || removed.length ? "wallet-changed-instructions" : "wallet-changed-message";
  return {
    outcome,
    byteIdentical,
    reviewedInstructions: before,
    signedInstructions: after,
    added,
    removed,
    reviewedFee: { baseFee: feeBefore.baseFee, priorityFee: feeBefore.priorityFee, total: feeBefore.total, limit: feeBefore.limit, microLamports: feeBefore.microLamports },
    feeAfterSigning: { baseFee: feeAfter.baseFee, priorityFee: feeAfter.priorityFee, total: feeAfter.total, limit: feeAfter.limit, microLamports: feeAfter.microLamports },
    feeIncreasedLamports: feeAfter.total - feeBefore.total,
  };
}

function walletErrText(err) {
  return err?.error?.message || err?.message || String(err);
}

async function runVariant({ connection, publicKey, signTransaction, variant }) {
  const out = { variant: variant.id, label: variant.label, result: "failed", message: "" };
  try {
    const latest = await connection.getLatestBlockhash("confirmed");
    // Price (even zero) first, then limit, then the transfer.
    const built = buildTestTransaction({ publicKey, blockhash: latest.blockhash, variant });
    out.checked = assertBudgetTestMessage(built, publicKey, variant);
    out.reviewedFeeBeforeWallet = assertWithinFeeCap(built.message); // throws (wallet not asked) above the cap
    const reviewed = snapshotMessage(built.message);
    out.method = "signTransaction";
    let signed;
    const endActivity = beginTxActivity(); // a wallet prompt is open: the launch lock must not open another one meanwhile
    try {
      signed = await signTransaction(built);
    } finally {
      endActivity();
    }
    const signedBytes = signed?.message?.serialize?.() ?? null;
    out.comparison = signed?.message ? compareReviewedAndSigned({ reviewed, signedBytes, signed: signed.message }) : null;
    out.result = out.comparison ? out.comparison.outcome : "no-transaction-returned";
    out.message = out.comparison?.byteIdentical
      ? "Wallet signed exactly what was reviewed. Nothing was sent."
      : "The wallet changed the message before signing. Nothing was sent.";
  } catch (err) {
    out.message = walletErrText(err);
    if (err?.blocked) out.result = "refused-before-wallet";
    else if (isUserRejection(err)) out.result = "rejected";
  }
  return out;
}

// Real web3 construction (legacy message): [SetComputeUnitPrice,] SetComputeUnitLimit, System transfer 1 lamport to self.
function buildTestTransaction({ publicKey, blockhash, variant }) {
  const specs = budgetInstructionSpecs({ units: TEST_LIMIT_UNITS, microLamports: 0, explicitPrice: false }); // [limit]
  const limit = specs[specs.length - 1];
  const list = [];
  if (variant.price !== null) {
    const b = new Uint8Array(9);
    b[0] = 3;
    new DataView(b.buffer).setBigUint64(1, BigInt(variant.price), true);
    list.push({ programId: COMPUTE_BUDGET_PROGRAM_ID, data: b }); // explicit price, including 0 (BALNEX's own builder omits a zero price)
  }
  list.push({ programId: COMPUTE_BUDGET_PROGRAM_ID, data: limit.data });
  const instructions = list.map((s) => ({ programId: new PublicKey(s.programId), keys: [], data: Buffer.from(s.data) }));
  instructions.push(SystemProgram.transfer({ fromPubkey: publicKey, toPubkey: publicKey, lamports: 1 }));
  const message = new TransactionMessage({ payerKey: publicKey, recentBlockhash: blockhash, instructions });
  return new VersionedTransaction(message.compileToLegacyMessage());
}
// Returns { ok:false, reason } when it could not run (nothing was asked of the wallet), otherwise
// { ok:true, cluster, wallet, tests:[A,B,C], capCheck, summary }.
export async function runBudgetSelfTest({ connection: rawConnection, publicKey, signTransaction, cluster }) {
  if (cluster !== "devnet") return { ok: false, reason: "This diagnostic runs on Devnet only." };
  if (!publicKey) return { ok: false, reason: "No wallet is connected." };
  if (typeof signTransaction !== "function") return { ok: false, reason: "This wallet doesn't offer transaction signing." };
  const connection = restrictConnection(rawConnection);
  try {
    await assertExpectedNetwork(connection);
  } catch (err) {
    return { ok: false, reason: walletErrText(err) };
  }
  const tests = [];
  for (const variant of VARIANTS) tests.push(await runVariant({ connection, publicKey, signTransaction, variant }));

  // Cap gate check, no wallet involved: a BALNEX-built price of 375,000 micro-lamports (what Phantom added) would cost
  // 39,237 lamports of priority fee, above the cap, so it must be refused before the wallet is asked.
  let capCheck;
  try {
    const latest = await connection.getLatestBlockhash("confirmed");
    const over = buildTestTransaction({ publicKey, blockhash: latest.blockhash, variant: { id: "cap", label: "cap check", price: 375000 } });
    assertWithinFeeCap(over.message);
    capCheck = { refusedBeforeWallet: false, note: "UNEXPECTED: an over-cap fee was accepted." };
  } catch (err) {
    capCheck = err?.blocked
      ? { refusedBeforeWallet: true, priceMicroLamports: 375000, limit: TEST_LIMIT_UNITS, priorityFee: Math.ceil((375000 * TEST_LIMIT_UNITS) / 1e6), capLamports: TEST_FEE_CAP_LAMPORTS, note: err.message }
      : { refusedBeforeWallet: null, note: `The cap check could not run: ${walletErrText(err)}` };
  }
  const line = tests.map((t) => `${t.label}: ${t.result}${t.comparison ? ` (fee ${t.comparison.reviewedFee.total} -> ${t.comparison.feeAfterSigning.total} lamports)` : ""}`).join(" | ");
  return {
    ok: true,
    cluster,
    wallet: keyText(publicKey),
    tests,
    capCheck,
    summary: `${line}. Nothing was sent.`,
    note: "Diagnostic only: nothing was broadcast. Phantom's own selected network can't be read from a web page.",
  };
}
