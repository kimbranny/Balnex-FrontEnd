// Pool records + on-chain verification.
//
// Records in localStorage are only a *list of things to check*. They are never trusted:
// every record is re-verified against the chain (pool account, program owner, creation
// transaction, reserves, and the connected wallet's LP balance) before the UI unlocks
// anything for it.
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CLUSTER, WSOL_MINT } from "../config";
import { fetchPool } from "./raydium";
import { RECOVERY_SUBMITTED, classifySubmission, describeSubmission, strongCheckPlan } from "./poolRecovery";
import { lpAccountView } from "./removeLiquidity";
import { reportLock } from "./lifecycleClient";

const KEY = `balnex:pools:v1:${CLUSTER}`;

// One pool record per (owner, mint). If duplicates exist (older data, retries), they are merged
// into a single record, preferring the one that carries the successful pool data
// (creation signature + LP mint), then the newest.
export function mergePoolRecords(list) {
  const score = (r) => (r.signature ? 2 : 0) + (r.lpMint ? 1 : 0);
  const byKey = new Map();
  for (const record of list) {
    const key = `${record.owner}:${record.mint || record.poolId}`;
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, record);
      continue;
    }
    const [best, other] =
      score(record) > score(current) || (score(record) === score(current) && (record.createdAt || 0) > (current.createdAt || 0))
        ? [record, current]
        : [current, record];
    byKey.set(key, { ...other, ...Object.fromEntries(Object.entries(best).filter(([, v]) => v !== undefined && v !== null)) });
  }
  return [...byKey.values()];
}

// The stored list exactly as saved (NOT merged), for read-only audits that must see duplicates. Never written back.
export function loadRawPoolRecords() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.filter((r) => r && r.poolId && r.owner && r.cluster === CLUSTER) : [];
  } catch {
    return [];
  }
}

export function loadPoolRecords() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list)
      ? mergePoolRecords(list.filter((r) => r && r.poolId && r.owner && r.cluster === CLUSTER))
      : [];
  } catch {
    return [];
  }
}

function write(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Persistence is a convenience; the chain remains the source of truth.
  }
}

export function savePoolRecord(record) {
  // The mint is the canonical key: saving a pool for a mint updates that mint's record.
  write(mergePoolRecords([record, ...loadPoolRecords()]));
}

// For the record that must exist BEFORE a transaction is broadcast: saved, then read back from storage. Throws if storage
// refused it, so the caller can stop before anything leaves the device.
export function savePoolRecordDurably(record) {
  let wrote = true;
  try {
    localStorage.setItem(KEY, JSON.stringify(mergePoolRecords([record, ...loadPoolRecords()])));
  } catch {
    wrote = false;
  }
  const back = loadRawPoolRecords().find((r) => r.poolId === record.poolId && r.owner === record.owner && r.signature === record.signature);
  if (!wrote || !back) throw new Error("browser storage didn't keep the record");
  // Global lock: POOL_PENDING (a pending transaction, never success). Best effort and non-blocking: this does not touch signing.
  reportLock("poolPending", { wallet: record.owner, mint: record.mint, poolId: record.poolId, signature: record.signature, lastValidBlockHeight: record.lastValidBlockHeight ?? undefined });
  return back;
}

// Updates fields of one existing record. A patch value of undefined removes that field.
export function markPoolRecord(poolId, owner, patch) {
  write(
    loadPoolRecords().map((r) => {
      if (r.poolId !== poolId || r.owner !== owner) return r;
      const next = { ...r, ...patch };
      for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key];
      return next;
    })
  );
}

export function deletePoolRecord(poolId, owner) {
  write(loadPoolRecords().filter((r) => !(r.poolId === poolId && r.owner === owner)));
}

// For a record saved at submission time whose pool account isn't visible yet: asks the chain what
// happened to the transaction. Never concludes "failed" from a lookup error (errors propagate).
export async function checkSubmittedRecord(connection, record) {
  const { value } = await connection.getSignatureStatuses([record.signature], { searchTransactionHistory: true });
  const status = value[0];
  const valid =
    !status && record.blockhash
      ? await connection.isBlockhashValid(record.blockhash, { commitment: "confirmed" }).then((r) => r.value).catch(() => null)
      : null;
  return { ...describeSubmission(classifySubmission(status, valid)), signature: record.signature };
}

// status: verified | emptied | submitted | failed | expired | not_found | invalid | error
export async function verifyPool({ connection, getRaydium, record, owner, strongVerify = null, requireStrong = false }) {
  const sdk = await import("@raydium-io/raydium-sdk-v2");
  const programId =
    CLUSTER === "devnet" ? sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM : sdk.CREATE_CPMM_POOL_PROGRAM;

  let poolKey;
  try {
    poolKey = new PublicKey(record.poolId);
  } catch {
    return { status: "invalid", message: "The stored pool address isn't a valid address." };
  }

  try {
    const account = await connection.getAccountInfo(poolKey, "confirmed");
    if (!account) {
      if (record.recovery === RECOVERY_SUBMITTED && record.signature) return await checkSubmittedRecord(connection, record);
      return { status: "not_found", message: `No pool account exists at this address on Solana ${CLUSTER}.` };
    }
    if (!account.owner.equals(programId)) {
      return { status: "invalid", message: "This address exists but isn't a Raydium CPMM pool on this network." };
    }

    let txStatus = "unavailable";
    if (record.signature) {
      const { value } = await connection.getSignatureStatuses([record.signature], { searchTransactionHistory: true });
      const st = value[0];
      if (st?.err) return { status: "invalid", message: "The recorded creation transaction failed on-chain." };
      if (st?.confirmationStatus) txStatus = st.confirmationStatus;
    }

    const raydium = await getRaydium();
    const data = await fetchPool(raydium, record.poolId);
    const { poolInfo } = data;

    const addresses = [poolInfo.mintA.address, poolInfo.mintB.address];
    if (!addresses.includes(WSOL_MINT) || (record.mint && !addresses.includes(record.mint))) {
      return { status: "invalid", message: "This pool isn't the Token/SOL pair recorded for it." };
    }

    const solIsA = poolInfo.mintA.address === WSOL_MINT;
    const reserves = {
      token: Number(solIsA ? poolInfo.mintAmountB : poolInfo.mintAmountA),
      sol: Number(solIsA ? poolInfo.mintAmountA : poolInfo.mintAmountB),
    };
    const lpMint = poolInfo.lpMint.address;
    const [accounts, supply] = await Promise.all([
      connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(lpMint) }),
      connection.getTokenSupply(new PublicKey(lpMint), "confirmed"),
    ]);
    const lpRaw = accounts.value.reduce(
      (total, { account: a }) => total + BigInt(a.data.parsed.info.tokenAmount.amount),
      0n
    );

    // Only the associated LP account is withdrawable (that is what the SDK withdraws from); LP in other
    // accounts is reported separately and never counted as withdrawable.
    const lpView = lpAccountView(
      accounts.value.map(({ pubkey, account: a }) => ({ address: pubkey.toBase58(), amountRaw: a.data.parsed.info.tokenAmount.amount })),
      getAssociatedTokenAddressSync(new PublicKey(lpMint), owner).toBase58()
    );

    const base = {
      txStatus,
      lpWithdrawableRaw: lpView.withdrawableRaw,
      lpOtherRaw: lpView.otherRaw,
      poolInfo,
      poolKeys: data.poolKeys,
      lpMint,
      lpDecimals: poolInfo.lpMint.decimals,
      lpRaw,
      lpSupply: BigInt(supply.value.amount),
      reserves,
      tokenSymbol: (solIsA ? poolInfo.mintB : poolInfo.mintA).symbol || "",
      checkedAt: Date.now(),
    };

    // A pool with no reserves has been fully drained (e.g. after all liquidity was removed).
    if (!(reserves.token > 0 && reserves.sol > 0)) {
      return { status: "emptied", message: "All liquidity has been removed from this pool.", ...base };
    }
    // Records saved before submission carry what the reviewed transaction fixed (vaults, mints, LP mint, authority, creator,
    // AMM config). They must pass the strong check before they count as verified; with requireStrong (Devnet) a recovery
    // record from this flow that lacks those details can't be verified at all. Older records and Mainnet are unchanged.
    const plan = strongCheckPlan(record, { requireStrong, hasStrongVerifier: typeof strongVerify === "function" });
    if (plan === "blocked-no-verifier") return { status: "error", message: "This pool can't be verified strongly right now, so it isn't marked verified." };
    if (plan === "blocked-no-expected-pool") return { status: "error", message: "This record has no reviewed pool details, so it can't be verified strongly and isn't marked verified." };
    if (plan === "run") {
      try {
        await strongVerify({ connection, programId: programId.toBase58(), expected: { ...record.expectedPool, poolId: record.poolId, lpMint: record.expectedPool.lpMint || record.lpMint, tokenMint: record.mint, wsolMint: WSOL_MINT, solRaw: record.solDeposited }, signature: record.signature });
      } catch (err) {
        return { status: err?.details?.mismatch === false ? "error" : "invalid", message: err?.message || "The pool didn't pass the strong on-chain check." };
      }
    }
    return { status: "verified", ...base };
  } catch (err) {
    console.error("[BALNEX] pool verification error", err);
    return { status: "error", message: `Couldn't verify this pool right now: ${err?.message || err}` };
  }
}
