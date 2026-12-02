// On-chain discovery of Raydium CPMM pools. Read-only: nothing here builds, signs or sends a transaction.
//
// Nothing found by discovery (and nothing in localStorage) is trusted until verifyCandidate has checked it
// against the chain, on the CONNECTED cluster, using only that cluster's program id:
//   1. the account exists and is owned by the CPMM program;
//   2. its data has the PoolState discriminator and the expected length;
//   3. its AMM config account exists and is owned by the program;
//   4. its address is the canonical PDA derived from (program, config, mint0, mint1);
//   5. the LP mint is a classic SPL mint whose mint authority is the pool-authority PDA;
//   6. both vaults are token accounts of the right mints, owned by the pool-authority PDA.
// Only then is the pool "verified". A pool that is genuine but not a Token/SOL pair is "unsupported".
//
// Pool state layout (Raydium CPMM `PoolState`, from the SDK's CpmmPoolInfoLayout):
//   0 discriminator(8) | 8 ammConfig | 40 poolCreator | 72 vault0 | 104 vault1 | 136 lpMint |
//   168 mint0 | 200 mint1 | 232 mintProgram0 | 264 mintProgram1 | 296 observation | 328 bump | 329 status ...
//
// Discovery methods (all plain RPC reads; none uses a Raydium web API or any Mainnet data):
//   address  one account read, then verification
//   mint     derive the pool PDA for (mint, SOL) under every AMM config that exists on-chain, read them, verify
//   wallet   getProgramAccounts(program, memcmp poolCreator == wallet) + pools of LP mints the wallet holds
//            (LP mint candidates = held mints whose mint authority is the pool authority;
//             each found with getProgramAccounts(program, memcmp lpMint == mint))
// getProgramAccounts may be refused or rate-limited by an RPC provider; that is reported as incomplete discovery,
// never as "no pools".
import { withTimeout } from "./tokenCreation";

export const POOL_DISCRIMINATOR = [247, 237, 227, 245, 215, 195, 222, 70]; // sha256("account:PoolState")[:8]
export const POOL_OFFSETS = { ammConfig: 8, poolCreator: 40, vault0: 72, vault1: 104, lpMint: 136, mint0: 168, mint1: 200, status: 329 };
export const POOL_MIN_LENGTH = 330;
export const MAX_CONFIG_INDEX = 16; // AMM config accounts are probed at indexes 0..15
export const MAX_LP_CANDIDATES = 20;
const RPC_TIMEOUT_MS = 12000;

const u64At = (b, o) => {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(b[o + i]);
  return v;
};
const chunk = (list, n) => {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};
const text = (err) => err?.message || String(err);

// Returns the fields of a PoolState account or null when the bytes aren't one.
export function parsePoolAccount(data, toBase58) {
  if (!data || data.length < POOL_MIN_LENGTH) return null;
  if (!POOL_DISCRIMINATOR.every((byte, i) => data[i] === byte)) return null;
  const key = (o) => toBase58(data.slice(o, o + 32));
  return {
    configId: key(POOL_OFFSETS.ammConfig),
    poolCreator: key(POOL_OFFSETS.poolCreator),
    vault0: key(POOL_OFFSETS.vault0),
    vault1: key(POOL_OFFSETS.vault1),
    lpMint: key(POOL_OFFSETS.lpMint),
    mint0: key(POOL_OFFSETS.mint0),
    mint1: key(POOL_OFFSETS.mint1),
    status: data[POOL_OFFSETS.status],
  };
}

// SPL mint: coption<authority> at 0 (u32 tag + 32 bytes), supply u64 at 36, decimals at 44.
export function parseSplMint(data, toBase58) {
  if (!data || data.length < 82) return null;
  const tag = data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24);
  return { authority: tag === 1 ? toBase58(data.slice(4, 36)) : null, supply: u64At(data, 36), decimals: data[44] };
}

// SPL token account: mint at 0, owner at 32, amount u64 at 64.
export function parseSplTokenAccount(data, toBase58) {
  if (!data || data.length < 72) return null;
  return { mint: toBase58(data.slice(0, 32)), owner: toBase58(data.slice(32, 64)), amount: u64At(data, 64) };
}

const rpc = (promise, label) => withTimeout(promise, RPC_TIMEOUT_MS, label);

async function readAccounts(connection, keys, ctx) {
  const out = [];
  for (const part of chunk(keys, 100)) {
    const infos = await rpc(connection.getMultipleAccountsInfo(part.map(ctx.toKey), "confirmed"), "account lookup");
    out.push(...infos);
  }
  return out;
}

const ownerOf = (info, ctx) => (info ? ctx.toBase58(info.owner.toBytes ? info.owner.toBytes() : info.owner) : null);

// Verifies ONE candidate pool address. Never throws for chain facts (returns a status); RPC failures return
// status "error" so they can't be mistaken for "invalid" or "not found".
export async function verifyCandidate(connection, poolId, ctx) {
  const result = (status, reason, pool = null) => ({ status, reason, poolId, pool });
  try {
    const [info] = await readAccounts(connection, [poolId], ctx);
    if (!info) return result("not_found", `No account exists at this address on Solana ${ctx.cluster}.`);
    if (ownerOf(info, ctx) !== ctx.programId) return result("invalid", "This account isn't owned by the Raydium CPMM program on this network.");
    const state = parsePoolAccount(info.data, ctx.toBase58);
    if (!state) return result("invalid", "This account is owned by the CPMM program but isn't a pool.");

    const [config, lp, v0, v1] = await readAccounts(connection, [state.configId, state.lpMint, state.vault0, state.vault1], ctx);
    if (!config || ownerOf(config, ctx) !== ctx.programId) return result("invalid", "The pool's fee configuration isn't a CPMM config account on this network.");
    if (ctx.derivePoolId(state.configId, state.mint0, state.mint1) !== poolId) {
      return result("invalid", "This address isn't the canonical pool address for its token pair and fee configuration.");
    }
    const lpMint = lp && ownerOf(lp, ctx) === ctx.tokenProgram ? parseSplMint(lp.data, ctx.toBase58) : null;
    if (!lpMint || lpMint.authority !== ctx.authority) return result("invalid", "The pool's LP mint isn't a mint controlled by the pool authority.");

    const vault0 = v0 && ownerOf(v0, ctx) === ctx.tokenProgram ? parseSplTokenAccount(v0.data, ctx.toBase58) : null;
    const vault1 = v1 && ownerOf(v1, ctx) === ctx.tokenProgram ? parseSplTokenAccount(v1.data, ctx.toBase58) : null;
    if (!vault0 || vault0.mint !== state.mint0 || vault0.owner !== ctx.authority || !vault1 || vault1.mint !== state.mint1 || vault1.owner !== ctx.authority) {
      return result("invalid", "The pool's vaults don't hold the pool's tokens or aren't controlled by the pool authority.");
    }

    const solIs0 = state.mint0 === ctx.wsol;
    const solIs1 = state.mint1 === ctx.wsol;
    const pool = {
      poolId,
      configId: state.configId,
      poolCreator: state.poolCreator,
      lpMint: state.lpMint,
      lpDecimals: lpMint.decimals,
      lpSupply: lpMint.supply,
      mint0: state.mint0,
      mint1: state.mint1,
      tokenMint: solIs0 ? state.mint1 : solIs1 ? state.mint0 : null,
      pairsWithSol: solIs0 || solIs1,
      vaultTokenRaw: solIs0 ? vault1.amount : vault0.amount,
      vaultSolRaw: solIs0 ? vault0.amount : solIs1 ? vault1.amount : null,
      statusBits: state.status,
    };
    if (!pool.pairsWithSol) return result("unsupported", "A genuine CPMM pool, but not a Token/SOL pair. BALNEX manages Token/SOL pools only.", pool);
    return result("verified", "", pool);
  } catch (err) {
    return result("error", `Couldn't check this pool right now: ${text(err)}`);
  }
}

// Candidate pool addresses for a token mint: (mint, SOL) under every AMM config that exists on-chain.
async function candidatesForMint(connection, mint, ctx) {
  const configIds = [];
  for (let i = 0; i < MAX_CONFIG_INDEX; i += 1) configIds.push(ctx.deriveConfigId(i));
  const infos = await readAccounts(connection, configIds, ctx);
  const live = configIds.filter((id, i) => infos[i] && ownerOf(infos[i], ctx) === ctx.programId);
  const [m0, m1] = ctx.sortMints(mint, ctx.wsol);
  return live.map((configId) => ctx.derivePoolId(configId, m0, m1));
}

async function candidatesForWallet(connection, owner, ctx, issues) {
  const found = new Set();
  let complete = true;
  try {
    const accounts = await rpc(
      connection.getProgramAccounts(ctx.toKey(ctx.programId), {
        commitment: "confirmed",
        dataSlice: { offset: 0, length: 0 },
        filters: [{ memcmp: { offset: POOL_OFFSETS.poolCreator, bytes: owner } }],
      }),
      "pool search by creator"
    );
    for (const { pubkey } of accounts) found.add(ctx.toBase58(pubkey.toBytes ? pubkey.toBytes() : pubkey));
  } catch (err) {
    complete = false;
    issues.push(`Couldn't search for pools you created (${text(err)}). Some RPC providers don't allow this query.`);
  }

  try {
    const held = await rpc(connection.getParsedTokenAccountsByOwner(ctx.toKey(owner), { programId: ctx.toKey(ctx.tokenProgram) }, "confirmed"), "wallet token accounts");
    const mints = [...new Set(held.value.filter(({ account: a }) => BigInt(a.data.parsed.info.tokenAmount.amount) > 0n).map(({ account: a }) => a.data.parsed.info.mint))];
    const lpCandidates = [];
    for (const part of chunk(mints, 100)) {
      const infos = await rpc(connection.getMultipleAccountsInfo(part.map(ctx.toKey), "confirmed"), "mint lookup");
      infos.forEach((info, i) => {
        const parsed = info ? parseSplMint(info.data, ctx.toBase58) : null;
        if (parsed && parsed.authority === ctx.authority) lpCandidates.push(part[i]);
      });
    }
    if (lpCandidates.length > MAX_LP_CANDIDATES) {
      complete = false;
      issues.push(`Your wallet holds ${lpCandidates.length} LP tokens; only the first ${MAX_LP_CANDIDATES} were searched. Search by token mint or pool address for the rest.`);
    }
    for (const lpMint of lpCandidates.slice(0, MAX_LP_CANDIDATES)) {
      try {
        const accounts = await rpc(
          connection.getProgramAccounts(ctx.toKey(ctx.programId), {
            commitment: "confirmed",
            dataSlice: { offset: 0, length: 0 },
            filters: [{ memcmp: { offset: POOL_OFFSETS.lpMint, bytes: lpMint } }],
          }),
          "pool search by LP mint"
        );
        for (const { pubkey } of accounts) found.add(ctx.toBase58(pubkey.toBytes ? pubkey.toBytes() : pubkey));
      } catch (err) {
        complete = false;
        issues.push(`Couldn't look up the pool for one LP token (${text(err)}).`);
      }
    }
  } catch (err) {
    complete = false;
    issues.push(`Couldn't read your wallet's token accounts (${text(err)}).`);
  }
  return { poolIds: [...found], complete };
}

async function lpBalance(connection, owner, lpMint, ctx) {
  const res = await rpc(connection.getParsedTokenAccountsByOwner(ctx.toKey(owner), { mint: ctx.toKey(lpMint) }, "confirmed"), "LP balance");
  return res.value.reduce((sum, { account: a }) => sum + BigInt(a.data.parsed.info.tokenAmount.amount), 0n);
}

// input: { kind: "auto" | "address" | "mint" | "wallet", value, owner }. `owner` (the connected wallet) is used to show LP balances.
// Returns { ok, blocked?, message?, pools: [verifyCandidate results + lpBalanceRaw], issues: [], complete }.
export async function discoverPools(connection, input, ctx) {
  const issues = [];
  try {
    await ctx.assertNetwork();
  } catch (err) {
    return { ok: false, blocked: true, message: text(err), pools: [], issues, complete: false };
  }

  let poolIds = [];
  let complete = true;
  let kind = input.kind;
  try {
    if (kind === "auto") {
      // One pasted address: a pool (owned by the CPMM program) or a token mint (owned by the token program).
      const [info] = await readAccounts(connection, [input.value], ctx);
      if (!info) return { ok: false, message: `No account exists at this address on Solana ${ctx.cluster}.`, pools: [], issues, complete: true };
      const owner = ownerOf(info, ctx);
      if (owner === ctx.programId) kind = "address";
      else if (owner === ctx.tokenProgram && parseSplMint(info.data, ctx.toBase58)) kind = "mint";
      else return { ok: false, message: "That address is neither a Raydium CPMM pool nor an SPL token mint on this network.", pools: [], issues, complete: true };
    }
    if (kind === "address") poolIds = [input.value];
    else if (kind === "mint") poolIds = await candidatesForMint(connection, input.value, ctx);
    else {
      const wallet = await candidatesForWallet(connection, input.value, ctx, issues);
      poolIds = wallet.poolIds;
      complete = wallet.complete;
    }
  } catch (err) {
    return { ok: false, message: `Discovery couldn't finish: ${text(err)}`, pools: [], issues, complete: false };
  }

  // Deduplicate by pool address; one pool is only ever verified and listed once.
  poolIds = [...new Set(poolIds)];
  const pools = [];
  for (const poolId of poolIds) {
    const checked = await verifyCandidate(connection, poolId, ctx);
    // Derived candidates are expected not to exist for most configs: that is "no pool", not a result.
    if (checked.status === "not_found" && kind === "mint") continue;
    if (checked.status === "error") {
      complete = false;
      issues.push(`${checked.reason}`);
      pools.push(checked);
      continue;
    }
    if (checked.status === "verified" && input.owner) {
      try {
        checked.lpBalanceRaw = await lpBalance(connection, input.owner, checked.pool.lpMint, ctx);
      } catch (err) {
        checked.lpBalanceRaw = null;
        issues.push(`Couldn't read your LP balance for ${poolId} (${text(err)}).`);
        complete = false;
      }
    }
    pools.push(checked);
  }
  return { ok: true, pools, issues, complete };
}

// What to do with a verified discovered pool relative to the saved records (one record per wallet and token).
//   add       no record for this token: save it
//   exists    the same pool is already recorded
//   conflict  a DIFFERENT pool is already recorded for this token, so this one isn't added
export function planRecordFor(pool, owner, records) {
  const sameToken = records.filter((r) => r.owner === owner && r.mint === pool.tokenMint);
  if (sameToken.some((r) => r.poolId === pool.poolId)) return { action: "exists" };
  if (sameToken.length > 0) return { action: "conflict", existingPoolId: sameToken[0].poolId };
  return { action: "add" };
}

// A saved record for a discovered pool. It carries NO deposit amounts or signatures (unknown); verifyPool
// re-checks it against the chain again before anything is unlocked.
export function recordFromDiscovery(pool, owner, cluster, programId, now = Date.now()) {
  return {
    poolId: pool.poolId,
    owner,
    cluster,
    mint: pool.tokenMint,
    symbol: "",
    name: "",
    lpMint: pool.lpMint,
    programId,
    poolCreator: pool.poolCreator,
    discovered: true,
    discoveredAt: now,
    createdAt: now,
  };
}
