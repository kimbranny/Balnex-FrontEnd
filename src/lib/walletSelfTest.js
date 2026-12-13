import { SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { assertExpectedNetwork } from "./network";
import { isUserRejection } from "./tokenCreation";
import { beginTxActivity } from "./txActivity";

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
export const ALLOWED_RPC_METHODS = [
  "getLatestBlockhash",
  "isBlockhashValid",
  "getAddressLookupTable",
  "getGenesisHash",
  "getSlot",
  "getVersion",
  "getMultipleAccountsInfo",
];
const GENESIS_CLUSTERS = {
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet",
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet-beta",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY": "testnet",
};
const ALT_FORMATS = ["v0-alt", "v0-alt-ordinary"];
// Control: the SAME 3-account transfer as the lookup-table tests, but the extra account is a plain static key and
// there is no lookup table. It tells apart "Phantom dislikes the extra account" from "Phantom dislikes the table".
const STATIC_EXTRA = "v0-extra-static";
const U64_MAX = "18446744073709551615";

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
export function assertHarmless(tx, publicKey, format, lookupTable, extraAccount) {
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
  const extraKey = extraAccount?.toBase58?.();
  if (format === STATIC_EXTRA) {
    if (!extraKey || extraKey === wallet) block("the control test needs one extra account that is not the wallet");
    if (keys.length !== 3 || !keys.includes(SYSTEM_PROGRAM) || !keys.includes(extraKey)) block("the control message must hold exactly the wallet, the System program and the one extra account");
  } else if (keys.length !== 2 || keys[1] !== SYSTEM_PROGRAM) block("the message references accounts other than the wallet and the System program");
  if (instructions.length !== 1) block(`expected exactly 1 instruction, found ${instructions.length}`);

  const ix = instructions[0];
  if (keys[ix.programIdIndex] !== SYSTEM_PROGRAM) block("the instruction is not a System program instruction");
  if (!bytesEqual(Uint8Array.from(ix.data || []), TRANSFER_1_LAMPORT)) block("the instruction is not a transfer of exactly 1 lamport");
  const idx = Array.from(ix.accountKeyIndexes || []);
  if (idx.length < 2 || keys[idx[0]] !== wallet || keys[idx[1]] !== wallet) block("the transfer is not from the connected wallet to itself");

  if (ALT_FORMATS.includes(format)) {
    if (idx.length !== 3 || idx[2] < keys.length) block("the lookup-table test must carry exactly one extra account taken from the table");
    if (lookups.length !== 1 || lookups[0].accountKey?.toBase58?.() !== lookupTable?.toBase58?.()) block("the message does not use exactly the expected lookup table");
    if ((lookups[0].writableIndexes || []).length !== 0 || (lookups[0].readonlyIndexes || []).length !== 1) block("the lookup-table account must be read-only");
  } else if (format === STATIC_EXTRA) {
    if (idx.length !== 3 || keys[idx[2]] !== extraKey) block("the control transfer must carry exactly the one extra account");
    if (lookups.length !== 0) block("a lookup table is not allowed in the control test");
  } else {
    if (idx.length !== 2) block("unexpected extra accounts");
    if (lookups.length !== 0) block("a lookup table is only allowed in the lookup-table test");
  }
  return `1 System transfer of 1 lamport, wallet to itself, ${format}${ALT_FORMATS.includes(format) ? ", 1 read-only account from the lookup table" : format === STATIC_EXTRA ? ", 1 extra read-only account as a static key (no lookup table)" : ""}`;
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

// Read-only look at the first accounts of a lookup table: does each exist on this RPC, is it a program (executable)?
// Used to choose an ordinary (non-program) account for the second lookup-table test. Never throws.
async function inspectTableAccounts(connection, table, limit = 30) {
  const addresses = table?.state?.addresses || [];
  const slice = addresses.slice(0, limit);
  try {
    const infos = await connection.getMultipleAccountsInfo(slice, "confirmed");
    return slice.map((a, i) => ({
      index: i,
      address: a.toBase58(),
      exists: Boolean(infos[i]),
      executable: infos[i] ? Boolean(infos[i].executable) : null,
      owner: infos[i]?.owner?.toBase58?.() ?? null,
    }));
  } catch (err) {
    return null;
  }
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
    let extraStatic = null;
    if (ALT_FORMATS.includes(format) || format === STATIC_EXTRA) {
      // Same harmless transfer, but with one read-only account taken from the lookup table appended to it
      // (the System program ignores extra accounts), so the compiled message really contains a table lookup.
      const res = await connection.getAddressLookupTable(lookupTable);
      table = res?.value || null;
      let at = 0;
      if (table && (format === "v0-alt-ordinary" || format === STATIC_EXTRA)) {
        // Same test, but the account taken from the table must be an ordinary existing account, never a program.
        const found = await inspectTableAccounts(connection, table);
        const pick = found?.find((a) => a.exists && a.executable === false);
        if (!pick) {
          out.result = "skipped";
          out.lookupTable = lookupTable.toBase58();
          out.message = found ? "No ordinary (existing, non-program) account was found among the table's first 30 addresses." : "Couldn't read the table's accounts on this connection, so this test could not be built.";
          return out;
        }
        at = pick.index;
        out.lookupAccountOwner = pick.owner;
        out.lookupAccountExecutable = false;
      }
      const extra = table?.state?.addresses?.[at];
      if (!table || !extra) {
        out.result = "skipped";
        out.message = "The lookup table wasn't found (or is empty) on this connection, so this test could not be built.";
        return out;
      }
      instruction.keys.push({ pubkey: extra, isSigner: false, isWritable: false });
      out.lookupTable = lookupTable.toBase58();
      if (format === STATIC_EXTRA) {
        extraStatic = extra; // control: kept as a normal key, the table is NOT used for compiling
        out.extraAccount = extra.toBase58();
        out.extraAccountIndexInTable = at;
      } else {
        out.lookupAccount = extra.toBase58(); // the account that is resolved from the table
        out.lookupAccountIndex = at;
      }
    }
    const message = new TransactionMessage({ payerKey: publicKey, recentBlockhash: blockhash, instructions: [instruction] });
    const tx = new VersionedTransaction(
      format === "legacy" ? message.compileToLegacyMessage() : ALT_FORMATS.includes(format) ? message.compileToV0Message([table]) : message.compileToV0Message()
    );
    if (ALT_FORMATS.includes(format) && !(tx.message.addressTableLookups?.length > 0)) {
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
    out.checked = assertHarmless(tx, publicKey, format, lookupTable, extraStatic); // throws (and the wallet is not asked) if anything differs
    out.method = "signTransaction";
    // A wallet prompt is open: the launch lock must not open another one meanwhile.
    let signed;
    const endActivity = beginTxActivity();
    try {
      signed = await signTransaction(tx);
    } finally {
      endActivity();
    }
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

// Read-only description of the network side of the test, from BALNEX's own RPC connection. It can NOT see which network
// Phantom itself has selected (the wallet doesn't expose that to a web page), so that is stated plainly in the result.
// Every field is best-effort; a failing lookup is recorded and never stops the signing tests.
export async function probeCluster(connection, { cluster, lookupTable, table } = {}) {
  const probe = { configuredCluster: cluster ?? null, rpcOrigin: null, genesisHash: null, genesisCluster: null, matchesConfigured: null, slot: null, solanaCore: null, lookupTable: null, errors: [] };
  const attempt = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      probe.errors.push(`${name}: ${String(err?.message || err).slice(0, 120)}`);
      return null;
    }
  };
  try {
    probe.rpcOrigin = new URL(connection.rpcEndpoint).origin; // origin only: no path or query, so no API key can appear
  } catch {
    probe.rpcOrigin = null;
  }
  probe.genesisHash = await attempt("getGenesisHash", () => connection.getGenesisHash());
  if (probe.genesisHash) {
    probe.genesisCluster = GENESIS_CLUSTERS[probe.genesisHash] || "unknown";
    probe.matchesConfigured = cluster ? probe.genesisCluster === cluster : null;
  }
  probe.slot = await attempt("getSlot", () => connection.getSlot("confirmed"));
  const version = await attempt("getVersion", () => connection.getVersion());
  probe.solanaCore = version?.["solana-core"] ?? null;
  if (lookupTable) {
    const res = await attempt("getAddressLookupTable", () => connection.getAddressLookupTable(lookupTable));
    const t = res?.value;
    const accounts = t ? await inspectTableAccounts(connection, t, 10) : null;
    probe.lookupTable = {
      address: lookupTable.toBase58(),
      existsOnThisRpc: res ? Boolean(t) : null,
      addressCount: t?.state?.addresses?.length ?? null,
      deactivated: t ? String(t.state.deactivationSlot) !== U64_MAX : null,
      first10: accounts,
    };
  }
  probe.phantomSide =
    "Not readable from a web page: Phantom's own selected network must be checked by hand (Settings, Developer Settings). Legacy and plain V0 messages sign on any network, so they do not show it.";
  return probe;
}

// Returns { ok:false, reason } when it could not run (nothing was asked of the wallet), otherwise
// { ok:true, cluster, wallet, tests:[legacy, v0, v0-alt, v0-alt-ordinary], probe, summary }.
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
  const probe = await probeCluster(connection, { cluster, lookupTable });
  const tests = [];
  const legacy = await trySign({ ...base, format: "legacy" });
  tests.push(legacy);
  // A cancelled prompt ends the run: asking again would just be a second prompt the person declined.
  // Any other outcome (including a failure) does not stop the next test: each is recorded independently.
  if (legacy.result !== "rejected") tests.push(await trySign({ ...base, format: "v0" }));
  // Third test (only when a lookup table is supplied): a V0 message that really uses it. Skipped after a cancel.
  if (lookupTable && !tests.some((x) => x.result === "rejected")) tests.push(await trySign({ ...base, format: "v0-alt", lookupTable }));
  // Fourth test: the same, but the table account is an ordinary (non-program) account, as in the pool transaction.
  if (lookupTable && !tests.some((x) => x.result === "rejected")) tests.push(await trySign({ ...base, format: "v0-alt-ordinary", lookupTable }));
  // Fifth test (control): same 3-account transfer, extra account as a static key, no table.
  if (lookupTable && !tests.some((x) => x.result === "rejected")) tests.push(await trySign({ ...base, format: STATIC_EXTRA, lookupTable }));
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
  // What the two lookup-table results say together. These are readings of the evidence, not proof of a cause.
  const alt = by["v0-alt"], ord = by["v0-alt-ordinary"];
  if (by.legacy === "signed" && by.v0 === "signed" && alt && ord) {
    if (alt === "failed" && ord === "failed") summary += " Both lookup-table tests failed, including the one with an ordinary account, so the program account is not the cause: Phantom either can't resolve this table (check its selected network) or can't sign lookup-table messages at all.";
    else if (alt === "failed" && ord === "signed") summary += " The test with an ordinary account signed while the one with a program account failed, so the program account in the table is what Phantom rejects.";
    else if (alt === "signed" && ord === "failed") summary += " The program-account test signed but the ordinary-account one failed (unexpected). Report both results.";
  }
  const ctl = by[STATIC_EXTRA];
  if (ctl === "failed" && (alt === "failed" || ord === "failed")) summary += " The control (same extra account, NO lookup table) also failed, so Phantom is rejecting this extra-account transfer shape, not the lookup table.";
  else if (ctl === "signed" && alt === "failed" && ord === "failed") summary += " The control (same extra account, no lookup table) signed, so with this test shape the lookup table itself is what Phantom fails on.";
  if (probe.matchesConfigured === false) summary += ` BALNEX's own RPC is on ${probe.genesisCluster}, not ${cluster}.`;
  return { ok: true, cluster, wallet: publicKey.toBase58?.(), generatedAt: new Date().toISOString(), environment: environment(), probe, tests, summary };
}
