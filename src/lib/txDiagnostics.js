// Read-only, never-throwing description of a transaction BEFORE the wallet sees it: every compiled
// instruction with its account metas (signer / writable / where the key came from), the Address
// Lookup Table state, how the Raydium CPMM `initialize` data compares with what the user asked for,
// and whether the RPC could estimate the fee. It sends nothing and asks the wallet for nothing.
// Public data only (addresses, sizes, amounts); never keys.

const ALT_PROGRAM = "AddressLookupTab1e1111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const WSOL = "So11111111111111111111111111111111111111112";
const U64_MAX = (1n << 64n) - 1n;
const INIT_DISCRIMINATOR_HEX = "afaf6d1f0d989bed"; // [175,175,109,31,13,152,155,237] = sha256("global:initialize")[:8]
const TOKEN_ACCOUNT_SPACE = 165; // size of a token account; rent for it is read from the RPC, never hard-coded (it changes with the network)

const u64 = (bytes, offset) => {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(bytes[offset + i]);
  return v;
};
const u32 = (bytes, offset) => bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
const hex = (bytes, n) => Array.from(bytes.slice(0, n), (b) => b.toString(16).padStart(2, "0")).join("");
const errText = (err) => err?.message || String(err);

// Names for the CPMM `initialize` account list (index -> meaning), matching the SDK's instruction builder.
const CPMM_INIT_ACCOUNTS = [
  "creator (wallet)", "amm config", "pool authority", "pool state", "token mint A", "token mint B", "LP mint (created by this transaction)",
  "creator token account A", "creator token account B", "creator LP token account (created by the program)", "pool vault A", "pool vault B",
  "create-pool fee account", "observation state", "token program", "token program A", "token program B", "associated token program",
  "system program", "rent sysvar",
];

function decodeInstruction(ix, index, keys, message, expectedProgramId) {
  const staticCount = message.staticAccountKeys.length;
  const programId = keys[ix.programIdIndex].toBase58();
  const data = ix.data;
  const accounts = ix.accountKeyIndexes.map((i) => ({
    pubkey: keys[i].toBase58(),
    source: i < staticCount ? "static" : "lookup-table",
    signer: message.isAccountSigner(i),
    writable: message.isAccountWritable(i),
  }));
  const out = { index, programId, dataBytes: data.length, discriminator: hex(data, 8), accounts };
  if (programId === SYSTEM && u32(data, 0) === 3) {
    const seedLen = Number(u64(data, 36));
    out.kind = "System: createAccountWithSeed (temporary wrapped-SOL account)";
    out.lamports = String(u64(data, 44 + seedLen));
    out.space = String(u64(data, 52 + seedLen));
  } else if (programId === TOKEN && data[0] === 1) out.kind = "SPL Token: initializeAccount (wrapped SOL)";
  else if (programId === TOKEN && data[0] === 9) out.kind = "SPL Token: closeAccount (returns the temporary wrapped-SOL rent)";
  else if (programId === expectedProgramId && out.discriminator === INIT_DISCRIMINATOR_HEX && data.length === 32) {
    out.kind = "Raydium CPMM: initialize (create pool)";
    out.amountMaxA = String(u64(data, 8));
    out.amountMaxB = String(u64(data, 16));
    out.openTime = String(u64(data, 24));
    out.accountRoles = accounts.map((a, i) => `${i}: ${CPMM_INIT_ACCOUNTS[i] || "extra"} = ${a.pubkey}`);
  } else out.kind = "other";
  return out;
}

// Compares the decoded transaction with what the user asked for. Returns a list of mismatches (empty = consistent).
function compareWithExpected(decoded, expected, wsolRent) {
  const problems = [];
  if (!expected) return problems;
  const create = decoded.find((d) => d.amountMaxA !== undefined);
  if (!create) return ["No Raydium CPMM initialize instruction was found in the transaction."];
  const a = create.accounts[4]?.pubkey;
  const b = create.accounts[5]?.pubkey;
  const tokenIsA = a === expected.mint;
  const tokenIsB = b === expected.mint;
  if (!tokenIsA && !tokenIsB) problems.push("Neither pool mint is the token you selected.");
  if (tokenIsA ? b !== WSOL : a !== WSOL) problems.push("The pool's other mint is not wrapped SOL.");
  const tokenAmount = tokenIsA ? create.amountMaxA : create.amountMaxB;
  const solAmount = tokenIsA ? create.amountMaxB : create.amountMaxA;
  if (tokenAmount !== String(expected.tokenRaw)) problems.push(`Token amount in the transaction is ${tokenAmount}, expected ${expected.tokenRaw}.`);
  if (solAmount !== String(expected.solRaw)) problems.push(`SOL amount in the transaction is ${solAmount}, expected ${expected.solRaw}.`);
  if (expected.poolId && create.accounts[3]?.pubkey !== expected.poolId) problems.push("The pool address in the transaction differs from the one shown.");
  if (expected.lpMint && create.accounts[6]?.pubkey !== expected.lpMint) problems.push("The LP mint in the transaction differs from the one shown.");
  const wrap = decoded.find((d) => d.lamports !== undefined);
  // The wrapped-SOL account must hold the deposit plus the network's current rent minimum. If the RPC can't tell us
  // that minimum, this one comparison is skipped rather than guessed.
  if (wrap && wsolRent !== null && BigInt(wrap.lamports) !== BigInt(expected.solRaw) + wsolRent) {
    problems.push(`The temporary wrapped-SOL account is funded with ${wrap.lamports} lamports, expected ${BigInt(expected.solRaw) + wsolRent} (deposit plus the network's rent minimum of ${wsolRent}).`);
  }
  return problems;
}

async function describeTables(connection, message) {
  const lookups = message.addressTableLookups || [];
  const tables = [];
  const accounts = [];
  for (const lookup of lookups) {
    const address = lookup.accountKey.toBase58();
    const entry = { address, writableIndexes: [...lookup.writableIndexes], readonlyIndexes: [...lookup.readonlyIndexes] };
    try {
      const [res, info] = await Promise.all([connection.getAddressLookupTable(lookup.accountKey), connection.getAccountInfo(lookup.accountKey, "confirmed")]);
      const table = res?.value;
      entry.exists = Boolean(table && info);
      entry.ownerIsLookupTableProgram = info ? info.owner.toBase58() === ALT_PROGRAM : null;
      if (table) {
        accounts.push(table);
        const total = table.state.addresses.length;
        entry.addressCount = total;
        entry.active = table.state.deactivationSlot === U64_MAX || table.state.deactivationSlot === 18446744073709551615n;
        entry.deactivationSlot = String(table.state.deactivationSlot);
        entry.lastExtendedSlot = Number(table.state.lastExtendedSlot);
        entry.authority = table.state.authority ? table.state.authority.toBase58() : null;
        const bad = [...entry.writableIndexes, ...entry.readonlyIndexes].filter((i) => i >= total);
        entry.allIndexesInRange = bad.length === 0;
        entry.outOfRangeIndexes = bad;
        entry.resolvedWritable = entry.writableIndexes.filter((i) => i < total).map((i) => table.state.addresses[i].toBase58());
        entry.resolvedReadonly = entry.readonlyIndexes.filter((i) => i < total).map((i) => table.state.addresses[i].toBase58());
      }
    } catch (err) {
      entry.error = errText(err);
    }
    tables.push(entry);
  }
  return { tables, accounts };
}

export async function describeTransaction(connection, tx, { expectedProgramId, expected } = {}) {
  const report = { generatedAt: new Date().toISOString() };
  // Legacy `Transaction` objects have no `.message`; compile one. Versioned transactions carry theirs.
  let message = null;
  try {
    message = tx.message ?? tx.compileMessage();
  } catch (err) {
    report.error = `Couldn't compile the message: ${errText(err)}`;
  }
  // The fee estimate is gathered first and on its own: a decoding problem must never hide it.
  if (message) {
    try {
      const fee = await connection.getFeeForMessage(message, "confirmed");
      report.rpcFeeEstimate = typeof fee?.value === "number" ? { ok: true, lamports: fee.value } : { ok: false, value: fee?.value ?? null };
    } catch (err) {
      report.rpcFeeEstimate = { ok: false, error: errText(err) };
    }
  }
  try {
    if (!message) throw new Error(report.error);
    report.version = tx.message ? tx.version : "legacy";
    const { tables, accounts } = await describeTables(connection, message);
    report.lookupTables = tables;
    const resolved = message.getAccountKeys({ addressLookupTableAccounts: accounts });
    const staticCount = message.staticAccountKeys.length;
    const keys = [];
    for (let i = 0; i < resolved.length; i += 1) keys.push(resolved.get(i));
    report.accountKeyCounts = { static: staticCount, fromLookupTables: keys.length - staticCount, total: keys.length };
    report.instructions = message.compiledInstructions.map((ix, i) => decodeInstruction(ix, i, keys, message, expectedProgramId));
    let wsolRent = null;
    try {
      wsolRent = BigInt(await connection.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SPACE, "confirmed"));
      report.rentMinimumForTokenAccount = String(wsolRent);
    } catch {
      report.rentMinimumForTokenAccount = null;
    }
    report.consistencyProblems = compareWithExpected(report.instructions, expected, wsolRent);
    try {
      report.serializedBytes = tx.message ? tx.serialize().length : tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    } catch (err) {
      report.serializedBytes = null;
      report.serializeError = errText(err);
    }
  } catch (err) {
    report.error = errText(err);
  }
  return report;
}

