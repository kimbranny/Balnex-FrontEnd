// Read-only on-chain audit of one stored pool record ("Verify on-chain").
//
// It never signs, sends, simulates or writes anything, and never changes or deletes a stored record. Browser storage is
// treated as a list of CLAIMS (pool, LP mint, signatures); every claim is checked against the chain:
//   1. Raydium CPMM derivation: which LP mint / vaults / authority / observation account belong to the pool address.
//   2. The pool account itself: owned by the CPMM program, and the LP mint, vaults and mints stored INSIDE it.
//   3. The creation transaction: exists, succeeded, and its create-pool instruction names THIS pool and LP mint.
//   4. Each removal transaction: exists, succeeded, its withdraw instruction names THIS pool; LP burned, token and SOL
//      returned (from the pool vaults' balance change, which excludes fees and rent), plus the wallet's own net balance.
//   5. Whether other local records for the same wallet+token disagree (never merged into this one).
// Anything that can't be read is "unknown" (verification unavailable), never a pass.
import { PublicKey } from "@solana/web3.js";

export const WSOL = "So11111111111111111111111111111111111111112";
const CREATE_DISC = [175, 175, 109, 31, 13, 152, 155, 237]; // Raydium CPMM `initialize`
const WITHDRAW_DISC = [183, 18, 70, 156, 148, 109, 161, 34]; // Raydium CPMM `withdraw`
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

const str = (k) => (typeof k === "string" ? k : k?.toBase58?.());
const discEq = (data, disc) => !!data && data.length >= disc.length && disc.every((b, i) => data[i] === b);
const u64At = (data, off) => {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(data[off + i]);
  return v;
};

// Real derivation (Raydium CPMM seeds). Injected in tests that can't load web3.js.
export function defaultDerive(seeds, programId) {
  const enc = new TextEncoder();
  const bytes = seeds.map((s) => (typeof s === "string" ? enc.encode(s) : new PublicKey(s.pk).toBytes()));
  return PublicKey.findProgramAddressSync(bytes, new PublicKey(programId))[0].toBase58();
}

// The addresses the Raydium CPMM program derives for a pool address. Pure and offline.
export function deriveCpmm(derive, programId, poolId, tokenMint) {
  const pool = { pk: poolId };
  return {
    authority: derive(["vault_and_lp_mint_auth_seed"], programId),
    lpMint: derive(["pool_lp_mint", pool], programId),
    observation: derive(["observation", pool], programId),
    solVault: derive(["pool_vault", pool, { pk: WSOL }], programId),
    tokenVault: tokenMint ? derive(["pool_vault", pool, { pk: tokenMint }], programId) : null,
  };
}

// CPMM PoolState layout (same offsets as the SDK's CpmmPoolInfoLayout): 8-byte discriminator, then public keys.
export function decodePoolState(data) {
  if (!data || data.length < 341) return null;
  const key = (i) => new PublicKey(data.slice(8 + 32 * i, 40 + 32 * i)).toBase58();
  return {
    config: key(0),
    creator: key(1),
    vaultA: key(2),
    vaultB: key(3),
    lpMint: key(4),
    mintA: key(5),
    mintB: key(6),
    observation: key(9),
    lpDecimals: data[330],
    decimalsA: data[331],
    decimalsB: data[332],
    lpSupplyRaw: u64At(data, 333),
  };
}

const check = (id, label, result, detail = "") => ({ id, label, result, detail });
const pass = (id, label, detail) => check(id, label, "pass", detail);
const fail = (id, label, detail) => check(id, label, "fail", detail);
const unknown = (id, label, detail) => check(id, label, "unknown", detail);

async function rpc(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 160) };
  }
}

// Everything the audit needs from one transaction, or a reason it couldn't be read.
export function readTransaction(tx) {
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message || !meta) return { problem: "metadata_missing" };
  let keys;
  try {
    const all = message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
    keys = [...all.staticAccountKeys, ...(all.accountKeysFromLookups?.writable || []), ...(all.accountKeysFromLookups?.readonly || [])].map(str);
  } catch {
    return { problem: "metadata_missing" };
  }
  if (!Array.isArray(message.compiledInstructions) || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)) return { problem: "metadata_missing" };
  return {
    keys,
    meta,
    failed: !!meta.err,
    feePayer: keys[0],
    instructions: message.compiledInstructions.map((ix) => ({
      program: keys[ix.programIdIndex],
      data: Uint8Array.from(ix.data || []),
      accounts: Array.from(ix.accountKeyIndexes || []).map((i) => keys[i]),
    })),
  };
}

const balanceOf = (list, index) => {
  const e = (list || []).find((b) => b.accountIndex === index);
  return e ? BigInt(e.uiTokenAmount?.amount ?? 0) : 0n;
};

// Amounts for one successful withdraw, from transaction metadata only (never from frontend estimates).
export function analyseWithdraw(t, { owner, derived, lpMint, tokenMint }) {
  const ixOf = t.instructions.find((ix) => discEq(ix.data, WITHDRAW_DISC) && ix.accounts.length >= 13);
  const idx = (addr) => t.keys.indexOf(addr);
  const vaultDrop = (vault) => {
    const i = idx(vault);
    if (i < 0) return null;
    return balanceOf(t.meta.preTokenBalances, i) - balanceOf(t.meta.postTokenBalances, i);
  };
  const ownerTokenDelta = (mint) => {
    const sum = (list) => (list || []).filter((b) => b.mint === mint && b.owner === owner).reduce((a, b) => a + BigInt(b.uiTokenAmount?.amount ?? 0), 0n);
    return sum(t.meta.postTokenBalances) - sum(t.meta.preTokenBalances);
  };
  const lpBurned = -ownerTokenDelta(lpMint);
  const walletIdx = idx(owner);
  const walletNetLamports = walletIdx >= 0 ? BigInt(t.meta.postBalances[walletIdx]) - BigInt(t.meta.preBalances[walletIdx]) : null;
  const fee = BigInt(t.meta.fee ?? 0);
  const solFromPool = vaultDrop(derived.solVault);
  const tokenFromPool = derived.tokenVault ? vaultDrop(derived.tokenVault) : null;
  return {
    ix: ixOf || null,
    lpAmountInInstruction: ixOf ? u64At(ixOf.data, 8) : null,
    lpBurnedRaw: lpBurned,
    tokenReturnedRaw: tokenFromPool,
    solReturnedLamports: solFromPool,
    walletTokenDeltaRaw: tokenMint ? ownerTokenDelta(tokenMint) : null,
    walletNetLamports,
    feeLamports: fee,
    // What the wallet's SOL balance moved by, other than the liquidity returned and the network fee: rent for accounts
    // created in this transaction (negative) or refunded (positive). Shown separately so it isn't mistaken for liquidity.
    rentAndOtherLamports: walletNetLamports !== null && solFromPool !== null ? walletNetLamports + fee - solFromPool : null,
    createdTokenAccounts: t.instructions.filter((ix) => ix.program === ASSOCIATED_TOKEN_PROGRAM).length,
  };
}

// siblings: { poolRecords: raw local pool records (unmerged), launch: the launch record or null, removals: remove attempts }.
export async function auditPool({ connection, record, siblings = {}, removalSignatures = [], programId, derive = defaultDerive, now = Date.now() }) {
  const checks = [];
  const out = { checkedAt: now, record: { poolId: record.poolId, mint: record.mint, lpMint: record.lpMint || null, owner: record.owner } };
  const add = (c) => checks.push(c);

  // ---- 1. derivation (offline) ----
  let derived;
  try {
    derived = deriveCpmm(derive, programId, record.poolId, record.mint);
  } catch (err) {
    derived = null;
    add(unknown("derive", "Raydium derivation for this pool address", `couldn't derive: ${String(err?.message || err).slice(0, 100)}`));
  }
  out.derived = derived;
  if (derived && record.lpMint) {
    if (record.lpMint === derived.lpMint) add(pass("lp_derived", "Stored LP mint is the one Raydium derives for this pool", record.lpMint));
    else add(fail("lp_derived", "Stored LP mint is NOT the one Raydium derives for this pool", `stored ${record.lpMint}, derived ${derived.lpMint}`));
  } else if (derived && !record.lpMint) add(unknown("lp_derived", "Stored LP mint", "the record has no LP mint to compare"));

  // ---- 2. the pool account ----
  const acct = await rpc(() => connection.getAccountInfo(new PublicKey(record.poolId), "confirmed"));
  if (!acct.ok) add(unknown("pool_account", "Pool account on-chain", `RPC unavailable: ${acct.error}`));
  else if (!acct.value) add(fail("pool_account", "Pool account on-chain", "no account exists at this address"));
  else if (str(acct.value.owner) !== programId) add(fail("pool_account", "Pool account on-chain", `owned by ${str(acct.value.owner)}, not the Raydium CPMM program`));
  else {
    const state = decodePoolState(acct.value.data);
    if (!state) add(unknown("pool_account", "Pool account on-chain", "the account data is incomplete"));
    else {
      out.pool = state;
      add(pass("pool_account", "Pool account is owned by the Raydium CPMM program", record.poolId));
      if (derived) {
        add(state.lpMint === derived.lpMint ? pass("pool_lp", "LP mint stored in the pool account = derived LP mint", state.lpMint) : fail("pool_lp", "LP mint stored in the pool account differs from the derived one", `pool says ${state.lpMint}, derived ${derived.lpMint}`));
        add(state.observation === derived.observation ? pass("pool_obs", "Observation account matches", state.observation) : fail("pool_obs", "Observation account differs", `${state.observation} vs ${derived.observation}`));
        const vaults = [state.vaultA, state.vaultB];
        add(vaults.includes(derived.solVault) ? pass("sol_vault", "SOL vault is the pool's own vault", derived.solVault) : fail("sol_vault", "Derived SOL vault is not one of the pool's vaults", derived.solVault));
        if (derived.tokenVault) add(vaults.includes(derived.tokenVault) ? pass("token_vault", "Token vault is the pool's own vault", derived.tokenVault) : fail("token_vault", "Derived token vault is not one of the pool's vaults", derived.tokenVault));
      }
      const mints = [state.mintA, state.mintB];
      add(mints.includes(WSOL) ? pass("sol_mint", "Pool pairs with wrapped SOL", WSOL) : fail("sol_mint", "Pool does not contain wrapped SOL", mints.join(", ")));
      if (record.mint) add(mints.includes(record.mint) ? pass("token_mint", "Pool contains the recorded token", record.mint) : fail("token_mint", "Pool does NOT contain the recorded token", `pool mints ${mints.join(", ")}`));
      if (record.lpMint) add(state.lpMint === record.lpMint ? pass("record_lp_vs_pool", "Stored LP mint = LP mint inside the pool account", record.lpMint) : fail("record_lp_vs_pool", "Stored LP mint differs from the pool account's LP mint", `stored ${record.lpMint}, pool ${state.lpMint}`));
      if (record.owner && state.creator) add(unknown("creator", "Pool creator", `${state.creator}${state.creator === record.owner ? " (this wallet)" : " (a different wallet)"}`));
    }
  }
  if (out.pool?.lpMint) {
    const supply = await rpc(() => connection.getTokenSupply(new PublicKey(out.pool.lpMint), "confirmed"));
    if (supply.ok && supply.value?.value) out.lpSupplyRaw = String(supply.value.value.amount);
  }

  // ---- 3. creation transaction ----
  out.creation = { signature: record.signature || null };
  if (!record.signature) add(unknown("creation_tx", "Creation transaction", "the record has no creation signature"));
  else {
    const raw = await rpc(() => connection.getTransaction(record.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }));
    if (!raw.ok) add(unknown("creation_tx", "Creation transaction", `RPC unavailable: ${raw.error}`));
    else if (!raw.value) add(fail("creation_tx", "Creation transaction", "not found on this network"));
    else {
      const t = readTransaction(raw.value);
      if (t.problem) add(unknown("creation_tx", "Creation transaction", "the RPC reply has no usable transaction metadata"));
      else if (t.failed) add(fail("creation_tx", "Creation transaction", "it FAILED on-chain"));
      else {
        out.creation.status = "success";
        const ix = t.instructions.find((i) => i.program === programId && discEq(i.data, CREATE_DISC) && i.accounts.length >= 14);
        if (!ix) add(fail("creation_tx", "Creation transaction", "it succeeded but contains no Raydium create-pool instruction"));
        else {
          const [creator, , authority, poolState, , , lpMintIx] = ix.accounts;
          out.creation = { ...out.creation, pool: poolState, lpMint: lpMintIx, creator, authority };
          add(poolState === record.poolId ? pass("creation_pool", "Creation transaction created THIS pool", poolState) : fail("creation_pool", "Creation transaction belongs to a DIFFERENT pool", `transaction created ${poolState}, record says ${record.poolId}`));
          if (derived) add(lpMintIx === derived.lpMint ? pass("creation_lp", "Creation transaction's LP mint = derived LP mint", lpMintIx) : fail("creation_lp", "Creation transaction's LP mint differs from the derived one", `${lpMintIx} vs ${derived.lpMint}`));
          if (derived) add(authority === derived.authority ? pass("authority", "Pool authority = Raydium's derived authority", authority) : fail("authority", "Pool authority differs from the derived one", `${authority} vs ${derived.authority}`));
          add(t.feePayer === record.owner && creator === record.owner ? pass("creation_wallet", "Creation signed by the recorded wallet", creator) : fail("creation_wallet", "Creation wallet differs from the recorded wallet", `tx wallet ${creator}, record ${record.owner}`));
          out.creation.initialAmounts = { a: String(u64At(ix.data, 8)), b: String(u64At(ix.data, 16)) };
        }
      }
    }
  }

  // ---- 4. removal transactions ----
  const sigs = [...new Set(removalSignatures.filter(Boolean))];
  out.removals = [];
  for (const signature of sigs) {
    const entry = { signature };
    out.removals.push(entry);
    const raw = await rpc(() => connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }));
    const id = `removal_${signature.slice(0, 6)}`;
    if (!raw.ok) { add(unknown(id, `Removal transaction ${signature.slice(0, 8)}…`, `RPC unavailable: ${raw.error}`)); entry.status = "unavailable"; continue; }
    if (!raw.value) { add(fail(id, `Removal transaction ${signature.slice(0, 8)}…`, "not found on this network")); entry.status = "not_found"; continue; }
    const t = readTransaction(raw.value);
    if (t.problem) { add(unknown(id, `Removal transaction ${signature.slice(0, 8)}…`, "the RPC reply has no usable transaction metadata")); entry.status = "unavailable"; continue; }
    if (t.failed) { add(fail(id, `Removal transaction ${signature.slice(0, 8)}…`, "it FAILED on-chain: nothing was withdrawn")); entry.status = "failed"; continue; }
    entry.status = "success";
    const ix = t.instructions.find((i) => i.program === programId && discEq(i.data, WITHDRAW_DISC) && i.accounts.length >= 13);
    if (!ix) { add(fail(id, `Removal transaction ${signature.slice(0, 8)}…`, "it succeeded but contains no Raydium withdraw instruction")); continue; }
    entry.pool = ix.accounts[2];
    entry.lpMint = ix.accounts[12];
    add(ix.accounts[2] === record.poolId ? pass(`${id}_pool`, "Removal transaction withdrew from THIS pool", ix.accounts[2]) : fail(`${id}_pool`, "Removal transaction belongs to a DIFFERENT pool", `it withdrew from ${ix.accounts[2]}, record says ${record.poolId}`));
    if (derived) add(ix.accounts[12] === derived.lpMint ? pass(`${id}_lp`, "Removal burned THIS pool's LP mint", ix.accounts[12]) : fail(`${id}_lp`, "Removal's LP mint is not this pool's", `${ix.accounts[12]} vs ${derived.lpMint}`));
    add(t.feePayer === record.owner ? pass(`${id}_wallet`, "Removal signed by the recorded wallet", t.feePayer) : fail(`${id}_wallet`, "Removal wallet differs from the recorded wallet", `${t.feePayer} vs ${record.owner}`));
    if (derived && ix.accounts[2] === record.poolId) {
      const a = analyseWithdraw(t, { owner: record.owner, derived, lpMint: derived.lpMint, tokenMint: record.mint });
      entry.amounts = a;
      if (a.lpAmountInInstruction !== null && a.lpBurnedRaw !== a.lpAmountInInstruction) add(fail(`${id}_burn`, "LP burned (balance change) differs from the withdraw instruction", `${a.lpBurnedRaw} vs ${a.lpAmountInInstruction}`));
      else add(pass(`${id}_burn`, "LP tokens burned (from balances) = withdraw instruction amount", String(a.lpBurnedRaw)));
    }
  }

  // ---- 5. disagreement between local records (reported, never merged or corrected) ----
  const others = (siblings.poolRecords || []).filter((r) => r.owner === record.owner && r.mint === record.mint);
  const distinct = [...new Set(others.map((r) => r.poolId))];
  out.localRecords = distinct;
  if (distinct.length > 1) add(fail("dup_pools", "More than one stored pool for this wallet and token", distinct.join(" · ")));
  const lps = [...new Set(others.map((r) => r.lpMint).filter(Boolean))];
  if (lps.length > 1) add(fail("dup_lp", "Stored records disagree on the LP mint", lps.join(" · ")));
  if (siblings.launch) {
    const l = siblings.launch;
    if (l.poolId && l.poolId !== record.poolId) add(fail("launch_pool", "The launch record names a different pool", `launch ${l.poolId}, pool record ${record.poolId}`));
    if (l.lpMint && derived && l.lpMint !== derived.lpMint) add(fail("launch_lp", "The launch record's LP mint is not the one Raydium derives for its pool", `launch ${l.lpMint}, derived ${derived.lpMint}`));
    if (l.creationSignature && record.signature && l.creationSignature !== record.signature) add(fail("launch_sig", "The launch record names a different creation transaction", `${l.creationSignature} vs ${record.signature}`));
  }

  out.checks = checks;
  const failed = checks.filter((c) => c.result === "fail");
  const unk = checks.filter((c) => c.result === "unknown" && c.id !== "creator");
  const txProblem = failed.some((c) => /FAILED on-chain/.test(c.detail));
  out.status = failed.length ? (txProblem && failed.every((c) => /FAILED on-chain/.test(c.detail)) ? "problem" : "mismatch") : unk.length ? "unavailable" : "verified";
  return out;
}
