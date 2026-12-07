// Raydium CPMM helpers.
//
// The SDK is loaded lazily so the rest of the app (token creation, management,
// trending) keeps working even if the SDK fails to load in a given browser/build.
//
// The SDK only BUILDS the transaction here. Signing, sending, confirming and
// verifying are done by ./txRunner so every failure reports the exact stage.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import { CLUSTER, WSOL_MINT } from "../config";
import { StageError } from "./txRunner";
import { poolBuildsLegacyByDefault } from "./poolBuildMode";
import { COMPUTE_BUDGET_PROGRAM_ID, budgetInstructionSpecs } from "./computeBudget";
import { assertPositiveLamports } from "./solAmount";

// Last line of defence before a transaction is built: amounts must be positive integers, whatever the UI did.
function requirePositiveAmounts(amounts) {
  for (const [label, value] of amounts) {
    try {
      assertPositiveLamports(value, label);
    } catch (err) {
      throw new StageError("prepare", err.message, { submitted: false });
    }
  }
}
import { addSlippageBps, checkPlanAgainstTransaction, computePair, withCap } from "./addLiquidity";
import { burnForPercent, checkWithdrawAgainstTransaction, computeWithdraw, lpAccountView, removeSlippageBps } from "./removeLiquidity";

let cached = { key: "", promise: null };

export async function loadRaydium({ connection, publicKey, signAllTransactions }) {
  if (!publicKey) {
    throw new StageError("prepare", "Connect your wallet first.", { submitted: false });
  }

  const key = `${CLUSTER}:${publicKey.toBase58()}`;
  if (cached.key === key && cached.promise) return cached.promise;

  const promise = (async () => {
    const { Raydium } = await import("@raydium-io/raydium-sdk-v2");
    return Raydium.load({
      owner: publicKey,
      connection,
      cluster: CLUSTER,
      // Only used by the SDK's own execute(); BALNEX signs transactions itself.
      signAllTransactions,
      disableLoadToken: true,
      disableFeatureCheck: true,
      blockhashCommitment: "confirmed",
    });
  })();

  cached = { key, promise };
  promise.catch(() => {
    if (cached.promise === promise) cached = { key: "", promise: null };
  });
  return promise;
}

// Reads the mint from the chain: confirms it exists, which token program owns it,
// and its real decimals (never assumed).
export async function readMint(connection, mintAddress) {
  let mint;
  try {
    mint = new PublicKey(mintAddress);
  } catch {
    throw new StageError("prepare", "That token address isn't valid.", { submitted: false });
  }

  const info = await connection.getAccountInfo(mint, "confirmed");
  if (!info) {
    throw new StageError(
      "prepare",
      `This token's mint account wasn't found on Solana ${CLUSTER}. Make sure your wallet is on the same network the token was created on.`,
      { submitted: false }
    );
  }
  if (!info.owner.equals(TOKEN_PROGRAM_ID) && !info.owner.equals(TOKEN_2022_PROGRAM_ID)) {
    throw new StageError("prepare", "That address isn't an SPL token mint.", { submitted: false });
  }

  const parsed = await getMint(connection, mint, "confirmed", info.owner);
  return {
    mint: mintAddress,
    decimals: parsed.decimals,
    programId: info.owner.toBase58(),
    supply: parsed.supply,
  };
}

function apiToken({ address, decimals, programId, symbol = "", name = "" }) {
  return {
    chainId: CLUSTER === "devnet" ? 103 : 101,
    address,
    programId,
    decimals,
    symbol,
    name: name || symbol,
    logoURI: "",
    tags: [],
    extensions: {},
  };
}

const wsolToken = () =>
  apiToken({
    address: WSOL_MINT,
    decimals: 9,
    programId: TOKEN_PROGRAM_ID.toBase58(),
    symbol: "WSOL",
    name: "Wrapped SOL",
  });

// The SDK's legacy build() returns a Transaction with a fee payer but NO recent blockhash (it only
// sets one inside its own execute(), which BALNEX doesn't use). Without it web3.js throws
// "Transaction recentBlockhash required" as soon as the message is compiled (fee estimate,
// simulation, signing). This completes a legacy transaction in place; instructions are untouched.
// Versioned (V0) transactions already carry a blockhash and are returned unchanged.
export async function completeLegacyTransaction(connection, built, payer, commitment = "confirmed") {
  const tx = built?.transaction;
  if (!tx) return built;
  if (tx.version !== undefined && tx.message) return built; // V0: nothing to do

  if (!tx.recentBlockhash) {
    let latest;
    try {
      latest = await connection.getLatestBlockhash(commitment);
    } catch (err) {
      throw new StageError(
        "prepare",
        `Couldn't get a recent blockhash from the network (${err?.message || "network error"}). Try again in a moment.`,
        { submitted: false, cause: err }
      );
    }
    tx.recentBlockhash = latest.blockhash;
    tx.lastValidBlockHeight = latest.lastValidBlockHeight;
    tx.blockhashAcquiredAt = Date.now(); // diagnostics only; never serialized
  }

  if (!tx.feePayer) {
    tx.feePayer = payer;
  } else if (payer && !tx.feePayer.equals(payer)) {
    throw new StageError("prepare", "The pool transaction's fee payer isn't your connected wallet.", {
      submitted: false,
    });
  }

  // Extra signers supplied by the SDK (if any) must sign after the blockhash is set.
  if (Array.isArray(built.signers) && built.signers.length > 0) {
    tx.partialSign(...built.signers);
  }
  return built;
}

// BALNEX only builds management, pool and liquidity transactions for classic SPL Token mints. Token-2022 is
// shown in the wallet list but stays disabled until it is implemented and verified on a real network. The UI
// already hides those actions; this is the second line of defence inside the transaction builders.
const CLASSIC_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const isClassicTokenProgram = (programId) => programId === CLASSIC_TOKEN_PROGRAM;
export const CLASSIC_ONLY_MESSAGE =
  "This token uses the Token-2022 program (or an unrecognised one). BALNEX only supports classic SPL tokens for this action, so nothing was built.";

// Builds (does not send) the create-pool transaction.
export async function prepareCreatePool(raydium, { mintInfo, tokenRaw, solRaw, legacy = false }) {
  if (!isClassicTokenProgram(mintInfo?.programId)) throw new StageError("prepare", CLASSIC_ONLY_MESSAGE, { submitted: false });
  requirePositiveAmounts([["token amount", tokenRaw], ["SOL amount", solRaw]]);
  const sdk = await import("@raydium-io/raydium-sdk-v2");
  const isDevnet = CLUSTER === "devnet";

  const programId = isDevnet ? sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM : sdk.CREATE_CPMM_POOL_PROGRAM;
  const poolFeeAccount = isDevnet ? sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_FEE_ACC : sdk.CREATE_CPMM_POOL_FEE_ACC;

  let feeConfigs;
  try {
    feeConfigs = await raydium.api.getCpmmConfigs();
  } catch (err) {
    throw new StageError(
      "prepare",
      `Couldn't load Raydium's fee configuration (${err?.message || "network error"}). Try again in a moment.`,
      { submitted: false, cause: err }
    );
  }
  if (!Array.isArray(feeConfigs) || feeConfigs.length === 0) {
    throw new StageError("prepare", "Raydium returned no fee configurations for this network.", { submitted: false });
  }

  if (isDevnet) {
    // Devnet uses its own program, so each config account id must be re-derived for it.
    feeConfigs.forEach((config) => {
      config.id = sdk.getCpmmPdaAmmConfigId(programId, config.index).publicKey.toBase58();
    });
  }
  const feeConfig = feeConfigs.find((config) => config.index === 0) || feeConfigs[0];

  let built;
  try {
    built = await raydium.cpmm.createPool({
      programId,
      poolFeeAccount,
      mintA: apiToken({ address: mintInfo.mint, decimals: mintInfo.decimals, programId: mintInfo.programId }),
      mintB: wsolToken(),
      mintAAmount: new BN(tokenRaw.toString()),
      mintBAmount: new BN(solRaw.toString()),
      startTime: new BN(0),
      feeConfig,
      associatedOnly: false,
      ownerInfo: { useSOLBalance: true },
      txVersion: legacy ? sdk.TxVersion.LEGACY : sdk.TxVersion.V0,
    });
  } catch (err) {
    throw new StageError("prepare", `Raydium couldn't build the pool transaction: ${err?.message || err}`, {
      submitted: false,
      cause: err,
    });
  }

  if (legacy) {
    await completeLegacyTransaction(raydium.connection, built, raydium.ownerPubKey);
  }

  const address = built.extInfo?.address || {};
  return {
    built,
    programId: programId.toBase58(),
    poolId: address.poolId?.toBase58?.() || "",
    lpMint: address.lpMint?.toBase58?.() || "",
    createPoolFeeLamports: Number(feeConfig.createPoolFee ?? 0) || 0,
  };
}

// Prepends BALNEX's own ComputeBudget instructions to an UNSIGNED legacy transaction (same order the pinned SDK's
// `computeBudgetConfig` produces). Refuses if the transaction is signed or already carries a ComputeBudget instruction,
// so the budget can never be applied twice or change a signed message.
export function applyComputeBudget(tx, { units, microLamports }) {
  if (tx.signatures?.some((s) => s.signature)) {
    throw new StageError("prepare", "Can't change the compute budget of a signed transaction.", { submitted: false });
  }
  if (tx.instructions.some((ix) => ix.programId.toBase58() === COMPUTE_BUDGET_PROGRAM_ID)) {
    throw new StageError("prepare", "The transaction already has compute-budget instructions.", { submitted: false });
  }
  const added = budgetInstructionSpecs({ units, microLamports }).map(
    (spec) => new TransactionInstruction({ programId: new PublicKey(spec.programId), keys: [], data: Buffer.from(spec.data) })
  );
  tx.instructions.unshift(...added);
  return added.length;
}

export async function fetchPool(raydium, poolId) {
  // Throws a readable error for malformed ids before touching the network.
  new PublicKey(poolId);
  const data = await raydium.cpmm.getPoolInfoFromRpc(poolId);
  if (!data?.poolInfo) throw new Error("Pool not found on this network.");
  return data;
}

// Reads a pool's live state for the add-liquidity flow: validates that the address is a Raydium
// CPMM pool on THIS network (owned by the cluster's CPMM program), then returns the SDK pool data
// plus exact raw reserves/supply (BigInt) straight from the pool account.
export async function loadPoolState(raydium, connection, poolId, injectedSdk) {
  const sdk = injectedSdk || (await import("@raydium-io/raydium-sdk-v2"));
  const programId =
    CLUSTER === "devnet" ? sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM : sdk.CREATE_CPMM_POOL_PROGRAM;

  let key;
  try {
    key = new PublicKey(poolId);
  } catch {
    throw new StageError("prepare", "That isn't a valid pool address.", { submitted: false });
  }
  const account = await connection.getAccountInfo(key, "confirmed");
  if (!account) {
    throw new StageError("prepare", `No pool exists at that address on Solana ${CLUSTER}.`, { submitted: false });
  }
  if (!account.owner.equals(programId)) {
    throw new StageError("prepare", `That address isn't a Raydium CPMM pool on Solana ${CLUSTER}.`, { submitted: false });
  }

  const data = await fetchPool(raydium, poolId);
  const { rpcData } = data;
  for (const side of [data.poolInfo?.mintA, data.poolInfo?.mintB]) {
    if (!isClassicTokenProgram(side?.programId)) throw new StageError("prepare", CLASSIC_ONLY_MESSAGE, { submitted: false });
  }
  return {
    ...data,
    programId: programId.toBase58(),
    reserveA: BigInt(rpcData.baseReserve.toString()),
    reserveB: BigInt(rpcData.quoteReserve.toString()),
    lpSupply: BigInt(rpcData.lpAmount.toString()),
  };
}

// Builds (does not send) the add-liquidity transaction from the pool's LIVE state.
//
// The typed amount is fixed and the other side comes from the pool ratio (computePair, exact BigInt).
// The SDK's default path mints (1 - slippage) x LP, which would deposit less than the user typed, so
// the amounts are passed in as `computeResult` instead: exact LP for the typed amount, and a
// slippage CEILING on both token amounts (the program only takes what the LP amount actually needs).
// The deposit instruction is then decoded from the built transaction and compared with the plan.
export async function prepareAddLiquidity(raydium, { poolId, inputRaw, baseIn, slippagePercent, sdk: injectedSdk }) {
  requirePositiveAmounts([["amount", inputRaw]]);
  const sdk = injectedSdk || (await import("@raydium-io/raydium-sdk-v2"));

  let state;
  try {
    state = await loadPoolState(raydium, raydium.connection, poolId, sdk);
  } catch (err) {
    if (err instanceof StageError) throw err;
    throw new StageError("prepare", `Couldn't read the pool right now: ${err?.message || err}`, { submitted: false, cause: err });
  }
  const { poolInfo, poolKeys } = state;

  if (poolInfo.mintA.extensions?.feeConfig || poolInfo.mintB.extensions?.feeConfig) {
    throw new StageError(
      "prepare",
      "This pool has a token with a transfer fee (Token-2022). BALNEX can't calculate those deposits exactly yet, so it won't build one.",
      { submitted: false }
    );
  }

  const pair = computePair({ reserveA: state.reserveA, reserveB: state.reserveB, lpSupply: state.lpSupply, inputRaw, baseIn });
  if (!pair.ok) throw new StageError("prepare", pair.error, { submitted: false });

  const bps = addSlippageBps(slippagePercent);
  const plan = {
    baseIn,
    inputRaw: pair.inputRaw,
    otherRaw: pair.otherRaw,
    lpRaw: pair.lpRaw,
    capInRaw: withCap(pair.inputRaw, bps),
    capOtherRaw: withCap(pair.otherRaw, bps),
    slippageBps: bps,
    reserveA: state.reserveA,
    reserveB: state.reserveB,
    lpSupply: state.lpSupply,
  };

  // The SDK looks up the LP and token accounts in a cached wallet token-account list (up to 3 minutes
  // old). Refresh it so an account created moments ago isn't treated as missing.
  await refreshWalletTokenAccounts(raydium, { optional: true });

  const BNCtor = injectedSdk?.BN || BN;
  let built;
  try {
    built = await raydium.cpmm.addLiquidity({
      poolInfo,
      poolKeys,
      inputAmount: new BNCtor(plan.capInRaw.toString()),
      baseIn,
      slippage: new sdk.Percent(bps, 10000),
      computeResult: {
        inputAmountFee: { amount: new BNCtor(plan.capInRaw.toString()), fee: undefined, expirationTime: undefined },
        anotherAmount: { amount: new BNCtor(plan.capOtherRaw.toString()), fee: undefined, expirationTime: undefined },
        maxAnotherAmount: { amount: new BNCtor(plan.capOtherRaw.toString()), fee: undefined, expirationTime: undefined },
        liquidity: new BNCtor(plan.lpRaw.toString()),
      },
      txVersion: sdk.TxVersion.V0,
    });
  } catch (err) {
    throw new StageError("prepare", `Raydium couldn't build the add-liquidity transaction: ${err?.message || err}`, {
      submitted: false,
      cause: err,
    });
  }

  const mismatches = built?.transaction ? checkPlanAgainstTransaction(built.transaction, state.programId, plan) : ["Raydium returned no transaction."];
  if (mismatches.length) {
    throw new StageError("prepare", `The built transaction doesn't match the preview, so it won't be sent. ${mismatches.join(" ")}`, {
      submitted: false,
    });
  }

  return { built, plan, state, programId: state.programId };
}

// Forces the SDK to re-read the wallet's token accounts. Verified in the SDK source (Account class):
// fetchWalletTokenAccounts({ forceUpdate: true }) bypasses its cache. The SDK's own lookups
// (getCreatedTokenAccount / getOrCreateTokenAccount) use that cache, so this runs right before building.
export async function refreshWalletTokenAccounts(raydium, { optional = false } = {}) {
  const fetcher = raydium?.account?.fetchWalletTokenAccounts;
  if (typeof fetcher !== "function") {
    if (optional) return;
    throw new StageError("prepare", "Couldn't refresh your token accounts, so the withdrawal wasn't built. Nothing was sent.", { submitted: false });
  }
  try {
    // commitment is explicit: left undefined the SDK reads the list at the connection's default (finalized)
    // level, which can lag the "confirmed" LP reads BALNEX shows by many seconds.
    await raydium.account.fetchWalletTokenAccounts({ forceUpdate: true, commitment: "confirmed" });
  } catch (err) {
    throw new StageError("prepare", `Couldn't refresh your token accounts: ${err?.message || err}. Nothing was sent.`, { submitted: false, cause: err });
  }
}

// The wallet's LP position for a pool: its ASSOCIATED LP account (the only one the SDK withdraws
// from) and any LP held in other accounts. Reads the chain; throws on RPC errors.
export async function readLpAccounts(connection, owner, lpMintAddress) {
  const lpMint = new PublicKey(lpMintAddress);
  const ata = getAssociatedTokenAddressSync(lpMint, owner);
  const response = await connection.getParsedTokenAccountsByOwner(owner, { mint: lpMint }, "confirmed");
  return lpAccountView(
    response.value.map(({ pubkey, account }) => ({ address: pubkey.toBase58(), amountRaw: account.data.parsed.info.tokenAmount.amount })),
    ata.toBase58()
  );
}

// Builds (does not send) a withdrawal from FRESH state: token accounts force-refreshed, the pool
// re-read from the chain, the withdrawable LP taken from the associated LP account. Amounts come from
// the pool's real reserves (exact BigInt). The built transaction's withdraw instruction is decoded and
// compared with the plan; any disagreement stops here, before the wallet is involved.
export async function prepareRemoveLiquidity(raydium, { poolId, owner, percent, slippagePercent, sdk: injectedSdk, legacy = poolBuildsLegacyByDefault(CLUSTER) }) {
  const sdk = injectedSdk || (await import("@raydium-io/raydium-sdk-v2"));

  await refreshWalletTokenAccounts(raydium);

  let state;
  try {
    state = await loadPoolState(raydium, raydium.connection, poolId, sdk);
  } catch (err) {
    if (err instanceof StageError) throw err;
    throw new StageError("prepare", `Couldn't read the pool right now: ${err?.message || err}`, { submitted: false, cause: err });
  }
  const { poolInfo, poolKeys } = state;

  if (poolInfo.mintA.extensions?.feeConfig || poolInfo.mintB.extensions?.feeConfig) {
    throw new StageError("prepare", "This pool has a token with a transfer fee (Token-2022). BALNEX can't calculate those withdrawals exactly yet, so it won't build one.", { submitted: false });
  }

  let lpView;
  try {
    lpView = await readLpAccounts(raydium.connection, owner, poolInfo.lpMint.address);
  } catch (err) {
    throw new StageError("prepare", `Couldn't read your LP balance: ${err?.message || err}. Nothing was sent.`, { submitted: false, cause: err });
  }
  if (lpView.withdrawableRaw <= 0n) {
    throw new StageError("prepare", lpView.otherRaw > 0n
      ? "Your LP tokens aren't in your associated LP account, so BALNEX can't withdraw them from here."
      : "Your wallet holds no LP tokens for this pool.", { submitted: false });
  }

  const burnRaw = burnForPercent(lpView.withdrawableRaw, percent);
  const bps = removeSlippageBps(slippagePercent);
  const calc = computeWithdraw({ baseReserve: state.reserveA, quoteReserve: state.reserveB, lpSupply: state.lpSupply, burnRaw, bps });
  if (!calc.ok) throw new StageError("prepare", calc.error, { submitted: false });
  if (calc.estARaw === 0n && calc.estBRaw === 0n) {
    throw new StageError("prepare", "This amount is too small to return any tokens.", { submitted: false });
  }
  const plan = { ...calc, percent: Number(percent), reserveA: state.reserveA, reserveB: state.reserveB, lpSupply: state.lpSupply, lpWithdrawableRaw: lpView.withdrawableRaw };

  let built;
  try {
    built = await raydium.cpmm.withdrawLiquidity({
      poolInfo,
      poolKeys,
      lpAmount: new BN(plan.burnRaw.toString()),
      slippage: new sdk.Percent(bps, 10000),
      txVersion: legacy ? sdk.TxVersion.LEGACY : sdk.TxVersion.V0,
    });
    // The SDK's legacy build has no blockhash yet; completing it only sets blockhash/fee payer (instructions untouched).
    if (legacy) await completeLegacyTransaction(raydium.connection, built, owner);
  } catch (err) {
    if (err instanceof StageError) throw err;
    throw new StageError("prepare", `Raydium couldn't build the remove-liquidity transaction: ${err?.message || err}`, { submitted: false, cause: err });
  }

  const mismatches = built?.transaction ? checkWithdrawAgainstTransaction(built.transaction, state.programId, plan) : ["Raydium returned no transaction."];
  if (mismatches.length) {
    throw new StageError("prepare", `The built transaction doesn't match the preview, so it won't be sent. ${mismatches.join(" ")} (The pool may have just changed; review again.)`, { submitted: false });
  }

  return { built, plan, state, lpView, programId: state.programId };
}
