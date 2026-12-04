import { SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { assertExpectedNetwork } from "./network";
import { isUserRejection } from "./tokenCreation";

// Wallet signing diagnostic. It asks the connected wallet to SIGN (never send) a harmless 1-lamport
// self-transfer, once as a legacy message, once as a V0 message without a lookup table, and once as a V0 message
// that really uses a lookup table. Each test is recorded on its own.
//
// SAFETY, enforced in code (and proven in tests/walletSelfTest.test.mjs), not just by convention:
//  1. The only wallet method this file can call is the `signTransaction` it is handed. It is never given
//     sendTransaction / signAndSendTransaction, and signed transactions are discarded (never stored or returned).
//  2. All RPC access goes through restrictConnection(): only read-only lookups are allowed (blockhash, lookup table,
//     genesis hash). Any other method, including every send/simulate method, throws before it can run.
//  3. Before the wallet is asked, assertHarmless() inspects the exact compiled message: exactly one System-program
//     transfer of 1 lamport from the connected wallet to itself, the wallet as the only signer and fee payer, and
//     (for the lookup-table test) one extra read-only account. Anything else is refused and the wallet is NOT asked.
// "signed" is only reported when the wallet returned a transaction carrying a real (non-zero) signature for the
// connected account; a resolved promise alone is not treated as success.

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
// Read-only RPC calls the test may make. Nothing that sends or simulates a transaction is on this list.
export const ALLOWED_RPC_METHODS = ["getLatestBlockhash", "isBlockhashValid", "getAddressLookupTable", "getGenesisHash"];

const walletErrCode = (err) => err?.error?.code ?? err?.code ?? null;
const walletErrText = (err) => err?.error?.message || err?.message || String(err);

// Exact error as the wallet reported it (code, message, name and the nested `error` object), as short plain text.
// Wallet errors carry no keys; the text is capped so a huge object can't flood the report.
function rawError(err) {
  try {
    const seen = new WeakSet();
    const text = JSON.stringify(
      err,
      (key, value) => {
        if (typeof value === "bigint") return value.toString();
        if (typeof value === "function") return undefined;
        if (value && typeof value === "object") {
          if (seen.has(value)) return "[circular]";
          seen.add(value);
          if (value instanceof Error) return { name: value.name, message: value.message, code: value.code, error: value.error };
        }
        return value;
      },
      0
    );
    return text && text.length > 700 ? `${text.slice(0, 700)}…` : text || null;
  } catch {
    return null;
  }
}

// A view of the connection that can only do the read-only lookups above. Everything else throws, so a send
// (or any other call) cannot happen from this file even by mistake.
export function restrictConnection(connection) {
  return new Proxy(connection || {}, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      if (ALLOWED_RPC_METHODS.includes(prop)) return value.bind(target);
      return () => {
        throw new Error(`Blocked: the wallet signing test may not call connection.${String(prop)}(). Nothing was sent.`);
      };
    },
  });
}

const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
// SystemProgram.transfer data: u32 little-endian instruction index 2, then the amount as u64 little-endian.
const TRANSFER_1_LAMPORT = Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);

// Throws (with `.blocked = true`) unless the compiled transaction is exactly the harmless test message.
export function assertHarmless(tx, publicKey, format, lookupTable) {
  const block = (why) => {
    throw Object.assign(new Error(`Safety check refused to ask the wallet: ${why}`), { blocked: true });
  };
  const wallet = publicKey.toBase58();
  const message = tx?.message;
  if (!message) block("no message");
  const keys = (message.staticAccountKeys || []).map((k) => k.toBase58());
  const instructions = message.compiledInstructions || [];
  const lookups = message.addressTableLookups || [];

  if (format === "legacy" ? tx.version !== "legacy" : tx.version !== 0) block(`wrong transaction version for the ${format} test`);
  if (message.header?.numRequiredSignatures !== 1) block("more than one signer is required");
  if (keys[0] !== wallet) block("the connected wallet is not the fee payer");
  if (keys.length !== 2 || keys[1] !== SYSTEM_PROGRAM) block("the message references accounts other than the wallet and the System program");
  if (instructions.length !== 1) block(`expected exactly 1 instruction, found ${instructions.length}`);

  const ix = instructions[0];
  if (keys[ix.programIdIndex] !== SYSTEM_PROGRAM) block("the instruction is not a System program instruction");
  if (!bytesEqual(Uint8Array.from(ix.data || []), TRANSFER_1_LAMPORT)) block("the instruction is not a transfer of exactly 1 lamport");
  const idx = Array.from(ix.accountKeyIndexes || []);
  if (idx.length < 2 || keys[idx[0]] !== wallet || keys[idx[1]] !== wallet) block("the transfer is not from the connected wallet to itself");

  if (format === "v0-alt") {
    if (idx.length !== 3 || idx[2] < keys.length) block("the lookup-table test must carry exactly one extra account taken from the table");
    if (lookups.length !== 1 || lookups[0].accountKey?.toBase58?.() !== lookupTable?.toBase58?.()) block("the message does not use exactly the expected lookup table");
    if ((lookups[0].writableIndexes || []).length !== 0 || (lookups[0].readonlyIndexes || []).length !== 1) block("the lookup-table account must be read-only");
  } else {
    if (idx.length !== 2) block("unexpected extra accounts");
    if (lookups.length !== 0) block("a lookup table is only allowed in the lookup-table test");
  }
  return `1 System transfer of 1 lamport, wallet to itself, ${format}${format === "v0-alt" ? ", 1 read-only account from the lookup table" : ""}`;
}

function signerSignature(signed, publicKey) {
  const keys = signed?.message?.staticAccountKeys;
  const sigs = signed?.signatures;
  if (!keys || !sigs || sigs.length === 0) return false;
  const i = keys.findIndex((k) => k.toBase58?.() === publicKey.toBase58?.());
  if (i < 0 || !sigs[i]) return false;
  return sigs[i].some((b) => b !== 0);
}

// A blockhash that the network confirms is still valid. Refreshes once if it isn't; if validity can't be read
// (RPC hiccup) the fresh blockhash is used and `valid` is null.
async function freshBlockhash(connection) {
  let latest = await connection.getLatestBlockhash("confirmed");
  let valid = await connection.isBlockhashValid(latest.blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
  if (valid === false) {
    latest = await connection.getLatestBlockhash("confirmed");
    valid = await connection.isBlockhashValid(latest.blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null);
  }
  return { blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight, valid };
}

async function trySign({ connection, publicKey, signTransaction, format, lookupTable }) {
  const out = { format, result: "failed", code: null, message: "" };
  try {
    const { blockhash, lastValidBlockHeight, valid } = await freshBlockhash(connection);
    out.blockhash = blockhash;
    out.lastValidBlockHeight = lastValidBlockHeight ?? null;
    out.blockhashValid = valid;
    if (valid === false) {
      out.message = "The network reported the blockhash as invalid twice, so the wallet was not asked.";
      return out;
    }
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
      out.lookupAccount = extra.toBase58(); // the account that is resolved from the table (index 0)
      out.lookupAccountIndex = 0;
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
    out.compiled = {
      version: tx.version,
      staticAccountKeys: tx.message.staticAccountKeys?.length ?? null,
      lookups: (tx.message.addressTableLookups || []).map((l) => ({ table: l.accountKey?.toBase58?.(), writableIndexes: [...l.writableIndexes], readonlyIndexes: [...l.readonlyIndexes] })),
      bytes: (() => { try { return tx.serialize().length; } catch { return null; } })(),
    };
    out.checked = assertHarmless(tx, publicKey, format, lookupTable); // throws (and the wallet is not asked) if anything differs
    out.method = "signTransaction";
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
    out.raw = rawError(err);
    if (err?.blocked) {
      out.result = "refused";
      out.code = null;
    } else if (isUserRejection(err)) {
      out.result = "rejected";
    }
  }
  return out;
}

function environment() {
  try {
    return {
      userAgent: typeof navigator !== "undefined" ? String(navigator.userAgent || "").slice(0, 220) : null,
      phantomProvider: typeof window !== "undefined" ? Boolean(window.phantom?.solana?.isPhantom || window.solana?.isPhantom) : null,
    };
  } catch {
    return null;
  }
}

// Returns { ok:false, reason } when it could not run (nothing was asked of the wallet), otherwise
// { ok:true, cluster, wallet, tests:[legacy, v0, v0-alt], summary }.
export async function runWalletSelfTest({ connection: rawConnection, publicKey, signTransaction, cluster, lookupTable }) {
  if (!publicKey) return { ok: false, reason: "No wallet is connected." };
  if (typeof signTransaction !== "function") return { ok: false, reason: "This wallet doesn't offer transaction signing." };
  const connection = restrictConnection(rawConnection);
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
  // Any other outcome (including a failure) does not stop the next test: each is recorded independently.
  if (legacy.result !== "rejected") tests.push(await trySign({ ...base, format: "v0" }));
  // Third test (only when a lookup table is supplied): a V0 message that really uses it. Skipped after a cancel.
  if (lookupTable && !tests.some((x) => x.result === "rejected")) tests.push(await trySign({ ...base, format: "v0-alt", lookupTable }));
  const by = Object.fromEntries(tests.map((x) => [x.format, x.result]));
  let summary;
  if (tests.some((x) => x.result === "refused")) summary = "A test was refused by the safety check before the wallet was asked (see the test's message). Nothing was requested for that test and nothing was sent.";
  else if (tests.some((x) => x.result === "rejected")) summary = "You cancelled a prompt, so the test is incomplete. Run it again and approve both prompts.";
  else if (by.legacy === "signed" && by.v0 === "signed" && by["v0-alt"] === "failed") summary = "Legacy and plain V0 signed, but V0 with the lookup table failed: Phantom can't handle or resolve that table (check Phantom is on the same network and try again later).";
  else if (by.legacy === "signed" && by.v0 === "signed" && by["v0-alt"] === "signed") summary = "Legacy, plain V0 and V0 with the lookup table all signed. The wallet and the table are fine, so -32603 comes from something specific to the pool transaction's contents.";
  else if (by.legacy === "signed" && by.v0 === "signed") summary = "Legacy and V0 signed" + (by["v0-alt"] === "skipped" ? " (the lookup-table test could not be built on this connection)." : ".") + " -32603 comes from something specific to the Add/Remove transaction.";
  else if (by.legacy === "signed" && by.v0 === "failed") summary = "Legacy signed but V0 failed: the wallet is failing on the V0 format itself.";
  else if (by.legacy === "failed" && by.v0 === "signed") summary = "V0 signed but legacy failed (unexpected). Report both results.";
  else summary = "Neither format signed: the problem is at the wallet or its network settings, not the Liquidity transactions.";
  return { ok: true, cluster, wallet: publicKey.toBase58?.(), generatedAt: new Date().toISOString(), environment: environment(), tests, summary };
}
