// Wallet token discovery for BOTH token programs (classic SPL Token and Token-2022). Read-only: nothing here builds,
// signs or sends a transaction.
//
// Trust rules:
//  - Token accounts are only decoded if the account itself is owned by the token program it was listed under.
//  - A mint's balance only counts if the mint account is owned by that same program and its decimals agree with
//    the token accounts. A mismatch is dropped, not "fixed up".
//  - Names and symbols are NOT read from the chain here and are never used to identify a token; the mint address is
//    the only identity. (The hook may attach names the person's own BALNEX launches saved locally, for display.)
//  - Failures are partial: one failed program or one failed batch of mint lookups never discards the rest. Tokens whose
//    mint details couldn't be loaded stay listed with `mintCheck: "unavailable"`, and management is disabled for them
//    (an unknown authority is never shown as "revoked").
export const MINT_BATCH_SIZE = 100; // getMultipleAccounts accepts at most 100 addresses per call
const TIMEOUT_MS = 15000;

const text = (err) => err?.message || String(err);
const keyText = (value) => (typeof value === "string" ? value : value?.toBase58?.() ?? null);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const validAmount = (value) => typeof value === "string" && /^\d+$/.test(value);
const validDecimals = (value) => Number.isInteger(value) && value >= 0 && value <= 255;

const NOTE_2022 = "BALNEX can't manage Token-2022 tokens yet. Authority changes and pool creation are only available for classic SPL tokens.";
const NOTE_UNAVAILABLE = "This token's mint details couldn't be loaded right now, so management is disabled. Press Refresh to try again.";
const NOTE_INVALID = "This token's mint didn't pass verification, so management is disabled.";

// programs: [{ id, standard, label, parsedProgram }]  (parsedProgram is the `program` name RPC reports)
// Returns { tokens, issues: [string], complete, fatal }. `fatal` = nothing could be read at all.
export async function scanWalletTokens(connection, owner, { programs, toKey = (v) => v, timeoutMs = TIMEOUT_MS }) {
  const issues = [];
  const holdings = new Map(); // mint -> { mint, standard, programId, decimals, raw, accounts, frozen }
  let programsRead = 0;
  let skipped = 0;

  for (const program of programs) {
    let listed;
    try {
      listed = await withTimeout(connection.getParsedTokenAccountsByOwner(toKey(owner), { programId: toKey(program.id) }, "confirmed"), timeoutMs, `${program.label} account lookup`);
    } catch (err) {
      issues.push(`Couldn't read your ${program.label} token accounts (${text(err)}).`);
      continue;
    }
    programsRead += 1;
    for (const entry of listed?.value || []) {
      const account = entry?.account;
      const parsed = account?.data?.parsed;
      const info = parsed?.info;
      // Verify the program that owns the account BEFORE trusting how it decodes.
      if (keyText(account?.owner) !== program.id || account?.data?.program !== program.parsedProgram || parsed?.type !== "account" || !info) {
        skipped += 1;
        continue;
      }
      if (typeof info.mint !== "string" || !info.mint || info.owner !== owner || info.state === "uninitialized") {
        skipped += 1;
        continue;
      }
      if (!validAmount(info.tokenAmount?.amount) || !validDecimals(info.tokenAmount?.decimals)) {
        skipped += 1;
        continue;
      }
      const raw = BigInt(info.tokenAmount.amount);
      const decimals = info.tokenAmount.decimals;
      const existing = holdings.get(info.mint);
      if (existing && (existing.programId !== program.id || existing.decimals !== decimals)) {
        // The same mint can't live under two programs or have two decimals: don't merge conflicting claims.
        existing.conflict = true;
        skipped += 1;
        continue;
      }
      if (existing) {
        existing.raw += raw;
        existing.accounts += 1;
        if (info.state === "frozen") existing.frozen += 1;
      } else {
        holdings.set(info.mint, { mint: info.mint, standard: program.standard, programId: program.id, parsedProgram: program.parsedProgram, decimals, raw, accounts: 1, frozen: info.state === "frozen" ? 1 : 0, conflict: false });
      }
    }
  }

  if (programsRead === 0 && programs.length > 0) {
    return { tokens: [], issues, complete: false, fatal: true };
  }
  if (skipped > 0) issues.push(`${skipped} token account${skipped === 1 ? " was" : "s were"} skipped because it didn't pass verification.`);

  // Mint lookups in batches of MINT_BATCH_SIZE. A failed batch only affects its own mints.
  const mints = [...holdings.keys()];
  const mintInfo = new Map(); // mint -> parsed account | "failed"
  let failedBatches = 0;
  for (const batch of chunk(mints, MINT_BATCH_SIZE)) {
    try {
      const res = await withTimeout(connection.getMultipleParsedAccounts(batch.map(toKey), { commitment: "confirmed" }), timeoutMs, "mint lookup");
      const values = res?.value;
      if (!Array.isArray(values) || values.length !== batch.length) throw new Error("incomplete response");
      batch.forEach((mint, i) => mintInfo.set(mint, values[i]));
    } catch (err) {
      failedBatches += 1;
      batch.forEach((mint) => mintInfo.set(mint, "failed"));
      issues.push(`A batch of ${batch.length} mint lookups failed (${text(err)}).`);
    }
  }

  const tokens = [];
  let unverified = 0;
  for (const holding of holdings.values()) {
    const lookup = mintInfo.get(holding.mint);
    let mintCheck = "ok";
    let parsedMint = null;
    if (lookup === "failed" || lookup === undefined) {
      mintCheck = "unavailable";
    } else if (holding.conflict) {
      mintCheck = "invalid";
    } else if (!lookup) {
      mintCheck = "invalid"; // the mint account doesn't exist
    } else if (keyText(lookup.owner) !== holding.programId || lookup.data?.program !== holding.parsedProgram || lookup.data?.parsed?.type !== "mint") {
      mintCheck = "invalid"; // mint owned by a different program than the token accounts claim
    } else {
      parsedMint = lookup.data.parsed.info;
      if (!parsedMint || parsedMint.decimals !== holding.decimals || parsedMint.isInitialized === false || !validAmount(parsedMint.supply)) {
        mintCheck = "invalid";
        parsedMint = null;
      }
    }
    if (mintCheck === "invalid") unverified += 1;

    const is2022 = holding.standard === "token-2022";
    const extensions = is2022 && parsedMint && Array.isArray(parsedMint.extensions) ? parsedMint.extensions.map((e) => e?.extension).filter(Boolean) : [];
    tokens.push({
      mint: holding.mint,
      standard: holding.standard,
      programId: holding.programId,
      decimals: holding.decimals,
      raw: holding.raw,
      uiAmount: Number(holding.raw) / 10 ** holding.decimals,
      accounts: holding.accounts,
      frozenAccounts: holding.frozen,
      supply: parsedMint ? parsedMint.supply : null,
      mintAuthority: parsedMint ? parsedMint.mintAuthority ?? null : null,
      freezeAuthority: parsedMint ? parsedMint.freezeAuthority ?? null : null,
      extensions,
      mintCheck,
      // Why management is off (empty = manageable). Token-2022 stays off until verified on a real network.
      manageNote: is2022 ? NOTE_2022 : mintCheck === "unavailable" ? NOTE_UNAVAILABLE : mintCheck === "invalid" ? NOTE_INVALID : "",
    });
  }
  if (unverified > 0) issues.push(`${unverified} token${unverified === 1 ? "" : "s"} failed mint verification and can't be managed.`);

  return { tokens, issues, complete: issues.length === 0 && failedBatches === 0, fatal: false };
}
