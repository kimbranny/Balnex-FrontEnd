// Independent verification of ONE Raydium CPMM pool from raw on-chain reads. Used by the lifecycle-lock server; it trusts
// nothing the browser says (no LP mint, vault, mint or creator is taken from a request: all of it is decoded from the pool
// account and then re-derived from the program's own seeds).
//
// Raydium CPMM facts this relies on (docs.raydium.io/products/cpmm, accounts + instructions):
//   - `initialize` stores lp_supply = sqrt(amount0 * amount1) but mints the creator only lp_supply - 100. The 100 base units are
//     counted in pool_state.lp_supply and are NEVER minted, so lp_mint.supply == pool_state.lp_supply - 100 for the life of the pool.
//   - `withdraw` pays floor(lp * vault / lp_supply) and subtracts lp from lp_supply, and accrued fees stay in the vaults.
//   So vault balances do NOT reach zero after a complete removal (the locked 100 units and uncollected fees keep a remainder), and
//   "the pool is drained" means: the LP MINT's supply is zero (every holder has withdrawn). No dust threshold is invented.
//   If the two supplies do not differ by exactly that documented lock, the pool is reported as inconsistent and nothing
//   advances or unlocks (fail closed).
export const WSOL = "So11111111111111111111111111111111111111112";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function encodeBase58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}
const u64At = (data, off) => {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(data[off + i]);
  return v;
};
// CPMM PoolState layout (same offsets as the audited decoder in lifecycleAudit.js and the SDK): 8-byte discriminator, then keys.
export function decodePoolState(data) {
  if (!data || data.length < 341) return null;
  const key = (i) => encodeBase58(data.slice(8 + 32 * i, 40 + 32 * i));
  // Fees still held in the vaults (not LP-owned): protocol 341/349, fund 357/365, creator 397/405 (token_0 then token_1, per the
  // documented PoolState field order). null when the account is too short to hold them, so a caller can't assume zero.
  const fees = data.length >= 413 ? { a: u64At(data, 341) + u64At(data, 357) + u64At(data, 397), b: u64At(data, 349) + u64At(data, 365) + u64At(data, 405) } : null;
  return { config: key(0), creator: key(1), vaultA: key(2), vaultB: key(3), lpMint: key(4), mintA: key(5), mintB: key(6), observation: key(9), lpDecimals: data[330], lpSupplyRaw: u64At(data, 333), accruedFees: fees };
}

export const LOCKED_LP = 100n;

const fail = (reason, detail = "", extra = {}) => ({ ok: false, reason, detail, ...extra });

// reads = {
//   account(address)      -> { owner: string, data: Uint8Array } | null
//   tokenAccount(address) -> { mint, owner, amount: bigint } | null
//   mintSupply(address)   -> bigint | null          (null = not a mint / doesn't exist)
// }
// Any read that throws makes the whole result { ok:false, reason:"unreadable" }, never a pass.
export async function evaluatePool({ poolId, programId, reads, derive }) {
  try {
    if (typeof derive !== "function") return fail("unreadable", "No address derivation was provided.", { kind: "internal" });
    const account = await reads.account(poolId);
    if (!account) return fail("not_found", "No account exists at the pool address.");
    if (account.owner !== programId) return fail("not_cpmm", "The account isn't owned by the Raydium CPMM program.");
    const state = decodePoolState(account.data);
    if (!state) return fail("bad_layout", "The account is too short to be a CPMM pool.");

    const pair = [state.mintA, state.mintB];
    if (state.mintA === state.mintB || pair.filter((m) => m === WSOL).length !== 1) return fail("not_sol_pair", "The pool isn't a Token/SOL pair.");
    const mint = state.mintA === WSOL ? state.mintB : state.mintA;

    // Every address stored inside the pool must be the one the program derives for THIS pool address.
    const pool = { pk: poolId };
    const authority = derive(["vault_and_lp_mint_auth_seed"], programId);
    const expectLp = derive(["pool_lp_mint", pool], programId);
    const expectVaultA = derive(["pool_vault", pool, { pk: state.mintA }], programId);
    const expectVaultB = derive(["pool_vault", pool, { pk: state.mintB }], programId);
    const expectObservation = derive(["observation", pool], programId);
    if (state.lpMint !== expectLp) return fail("address_mismatch", "The pool's LP mint isn't the one derived for this pool.");
    if (state.vaultA !== expectVaultA || state.vaultB !== expectVaultB) return fail("address_mismatch", "The pool's vaults aren't the ones derived for this pool.");
    if (state.observation !== expectObservation) return fail("address_mismatch", "The pool's observation account isn't the one derived for this pool.");

    const config = await reads.account(state.config);
    if (!config || config.owner !== programId) return fail("config_unrecognised", "The pool's AMM config isn't a CPMM program account.");

    const vaultA = await reads.tokenAccount(state.vaultA);
    const vaultB = await reads.tokenAccount(state.vaultB);
    if (!vaultA || !vaultB) return fail("vault_mismatch", "A pool vault isn't a readable token account.");
    if (vaultA.mint !== state.mintA || vaultB.mint !== state.mintB) return fail("vault_mismatch", "A pool vault holds a different token than the pool says.");
    if (vaultA.owner !== authority || vaultB.owner !== authority) return fail("vault_mismatch", "A pool vault isn't owned by the pool authority.");

    const mintSupply = await reads.mintSupply(state.lpMint);
    if (mintSupply === null || mintSupply === undefined) return fail("lp_mint_unreadable", "The LP mint couldn't be read.");
    if (BigInt(state.lpSupplyRaw) - BigInt(mintSupply) !== LOCKED_LP) {
      return fail("lp_supply_inconsistent", `pool lp_supply ${state.lpSupplyRaw} vs LP mint supply ${mintSupply}: not the documented lock of ${LOCKED_LP}.`);
    }

    const solIsA = state.mintA === WSOL;
    return {
      ok: true,
      poolId,
      mint,
      lpMint: state.lpMint,
      creator: state.creator,
      config: state.config,
      authority,
      observation: state.observation,
      accruedFees: state.accruedFees,
      vaultA: state.vaultA,
      vaultB: state.vaultB,
      mintA: state.mintA,
      mintB: state.mintB,
      solReserve: solIsA ? vaultA.amount : vaultB.amount,
      tokenReserve: solIsA ? vaultB.amount : vaultA.amount,
      mintSupply: BigInt(mintSupply),
      stateLpSupply: BigInt(state.lpSupplyRaw),
      lockedLp: LOCKED_LP,
      hasLiquidity: BigInt(mintSupply) > 0n,
      drained: BigInt(mintSupply) === 0n,
    };
  } catch (err) {
    // "rpc" = the Devnet read failed (retry later); "internal" = BALNEX's own check failed. Either way: not verified, never a pass.
    return fail("unreadable", String(err?.message || err).slice(0, 160), { kind: err?.rpc ? "rpc" : "internal" });
  }
}

// JSON-safe copy (BigInts as strings) for evidence stored in the lock record and API answers.
export const evidenceOf = (f) =>
  f?.ok
    ? { poolId: f.poolId, mint: f.mint, lpMint: f.lpMint, creator: f.creator, solReserve: String(f.solReserve), tokenReserve: String(f.tokenReserve), lpMintSupply: String(f.mintSupply), poolLpSupply: String(f.stateLpSupply), lockedLp: String(f.lockedLp) }
    : { ok: false, reason: f?.reason || "unreadable", detail: f?.detail || "", ...(f?.kind ? { kind: f.kind } : {}) };
