import { SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { assertExpectedNetwork } from "./network";
import { isUserRejection } from "./tokenCreation";

// Wallet signing diagnostic. It asks the connected wallet to SIGN (never send) a harmless 1-lamport
// self-transfer, once as a legacy message and once as a V0 message (the format Add/Remove Liquidity use).
// SAFETY: this function is not given `sendTransaction`, never calls sendRawTransaction/sendTransaction,
// and the signed transactions are discarded. A signature produced here cannot reach the network.
// "ok" is only reported when the wallet returned a transaction carrying a real (non-zero) signature
// for the connected account; a resolved promise alone is not treated as success.

const walletErrCode = (err) => err?.error?.code ?? err?.code ?? null;
const walletErrText = (err) => err?.error?.message || err?.message || String(err);

function signerSignature(signed, publicKey) {
  const keys = signed?.message?.staticAccountKeys;
  const sigs = signed?.signatures;
  if (!keys || !sigs || sigs.length === 0) return false;
  const i = keys.findIndex((k) => k.toBase58?.() === publicKey.toBase58?.());
  if (i < 0 || !sigs[i]) return false;
  return sigs[i].some((b) => b !== 0);
}

async function trySign({ connection, publicKey, signTransaction, format, lookupTable }) {
  const out = { format, result: "failed", code: null, message: "" };
  try {
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const instruction = SystemProgram.transfer({ fromPubkey: publicKey, toPubkey: publicKey, lamports: 1 });
    let table = null;
    if (format === "v0-alt") {
      // Same harmless transfer, but with one read-only account taken from the lookup table appended to it
      // (the System program ignores extra accounts), so the compiled message really contains a table lookup.
      const res = await connection.getAddressLookupTable(lookupTable);
      table = res?.value || null;
      const extra = table?.state?.addresses?.[0];
      if (!table || !extra) {
        out.result = "skipped";
        out.message = "The lookup table wasn't found (or is empty) on this connection, so this test could not be built.";
        return out;
      }
      instruction.keys.push({ pubkey: extra, isSigner: false, isWritable: false });
      out.lookupTable = lookupTable.toBase58();
    }
    const message = new TransactionMessage({ payerKey: publicKey, recentBlockhash: blockhash, instructions: [instruction] });
    const tx = new VersionedTransaction(
      format === "legacy" ? message.compileToLegacyMessage() : format === "v0-alt" ? message.compileToV0Message([table]) : message.compileToV0Message()
    );
    if (format === "v0-alt" && !(tx.message.addressTableLookups?.length > 0)) {
      out.result = "skipped";
      out.message = "The compiled message did not use the lookup table, so this test would not be meaningful.";
      return out;
    }
    const signed = await signTransaction(tx);
    if (signerSignature(signed, publicKey)) {
      out.result = "signed";
      out.message = "Wallet returned a signed transaction. It was not sent.";
    } else {
      out.message = "The wallet returned without a valid signature for the connected account.";
    }
  } catch (err) {
    out.code = walletErrCode(err);
    out.message = walletErrText(err);
    out.errorName = err?.name || null;
    if (isUserRejection(err)) out.result = "rejected";
  }
  return out;
}

// Returns { ok:false, reason } when it could not run (nothing was asked of the wallet), otherwise
// { ok:true, cluster, wallet, tests:[legacy, v0], summary }.
export async function runWalletSelfTest({ connection, publicKey, signTransaction, cluster, lookupTable }) {
  if (!publicKey) return { ok: false, reason: "No wallet is connected." };
  if (typeof signTransaction !== "function") return { ok: false, reason: "This wallet doesn't offer transaction signing." };
  try {
    await assertExpectedNetwork(connection);
  } catch (err) {
    return { ok: false, reason: walletErrText(err) };
  }
  const base = { connection, publicKey, signTransaction };
  const tests = [];
  const legacy = await trySign({ ...base, format: "legacy" });
  tests.push(legacy);
  // A cancelled prompt ends the run: asking again would just be a second prompt the person declined.
  if (legacy.result !== "rejected") tests.push(await trySign({ ...base, format: "v0" }));
  // Third test (only when a lookup table is supplied): a V0 message that really uses it. Skipped after a cancel.
  if (lookupTable && !tests.some((x) => x.result === "rejected")) tests.push(await trySign({ ...base, format: "v0-alt", lookupTable }));
  const by = Object.fromEntries(tests.map((x) => [x.format, x.result]));
  let summary;
  if (tests.some((x) => x.result === "rejected")) summary = "You cancelled a prompt, so the test is incomplete. Run it again and approve both prompts.";
  else if (by.legacy === "signed" && by.v0 === "signed" && by["v0-alt"] === "failed") summary = "Legacy and plain V0 signed, but V0 with the lookup table failed: Phantom can't handle or resolve that table (check Phantom is on the same network and try again later).";
  else if (by.legacy === "signed" && by.v0 === "signed" && by["v0-alt"] === "signed") summary = "Legacy, plain V0 and V0 with the lookup table all signed. The wallet and the table are fine, so -32603 comes from something specific to the pool transaction's contents.";
  else if (by.legacy === "signed" && by.v0 === "signed") summary = "Legacy and V0 signed" + (by["v0-alt"] === "skipped" ? " (the lookup-table test could not be built on this connection)." : ".") + " -32603 comes from something specific to the Add/Remove transaction.";
  else if (by.legacy === "signed" && by.v0 === "failed") summary = "Legacy signed but V0 failed: the wallet is failing on the V0 format itself.";
  else if (by.legacy === "failed" && by.v0 === "signed") summary = "V0 signed but legacy failed (unexpected). Report both results.";
  else summary = "Neither format signed: the problem is at the wallet or its network settings, not the Liquidity transactions.";
  return { ok: true, cluster, wallet: publicKey.toBase58?.(), tests, summary };
}
