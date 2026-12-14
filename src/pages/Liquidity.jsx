import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useConnectSheet } from "../components/WalletSheet";
import { PublicKey, Transaction } from "@solana/web3.js";
import { describeTransaction } from "../lib/txDiagnostics";
import { describeWalletRoute } from "../lib/walletRoute";
import { dependencies as declaredDeps } from "../../package.json";
import { runWalletSelfTest } from "../lib/walletSelfTest";
import { runBudgetSelfTest } from "../lib/budgetSelfTest";
import { poolBuildsLegacyByDefault } from "../lib/poolBuildMode";
import { useToast } from "../components/Toast";
import { CLUSTER, WSOL_MINT } from "../config";
import Diagnostics from "../components/Diagnostics";
import LaunchCard from "../components/LaunchCard";
import PoolPanel from "../components/PoolPanel";
import { markLiquidityCreated, markLiquidityRemoved, useActiveLaunch } from "../lib/launch";
import AddLiquidity from "../components/AddLiquidity";
import PoolFinder from "../components/PoolFinder";
import { getUnresolvedAdd, parseAmount, resolveAddAttempt, updateAddAttempt } from "../lib/addLiquidity";
import { assertPositiveLamports, evaluateSolAmount, parseSolAmount } from "../lib/solAmount";
import { useSolBalance } from "../lib/useSolBalance";
import { LIQUIDITY_ATTEMPT_EVENTS } from "../lib/liquidityGuard";
import { readTokenBalanceRaw } from "../lib/poolBalances";
import RemoveLiquidity from "../components/RemoveLiquidity";
import { deletePoolRecord, loadPoolRecords, markPoolRecord, savePoolRecord, savePoolRecordDurably, verifyPool } from "../lib/pools";
import { decodePoolState } from "../lib/lifecycleAudit";
import { assertExpectedNetwork, clusterLabel } from "../lib/network";
import { buildSubmittedRecord, isRecoveryRecord, mayRebuildAfter } from "../lib/poolRecovery";
import { applyComputeBudget, loadRaydium, prepareCreatePool, readLpAccounts, readMint } from "../lib/raydium";
import { MARGIN_PERCENT, MAX_NETWORK_FEE_LAMPORTS, PRIORITY_MICROLAMPORTS, costBreakdown, limitFromSimulation } from "../lib/computeBudget";
import {
  canUnlockLaunch,
  getRemoveAttemptToShow,
  getUnresolvedRemove,
  resolveRemoveAttempt,
  updateRemoveAttempt,
} from "../lib/removeLiquidity";
import {
  StageError,
  inspectTransaction,
  describeFee,
  estimateNetworkFee,
  signOnlyVerify,
  signSendConfirm,
  expectedPoolFromInstructions,
  verifyPoolStrong,
  simulateWithCost,
  toFailure,
  verifyPoolAccount,
} from "../lib/txRunner";
import { fromRawUnits, shorten } from "../lib/utils";
import RegisterPoolPanel from "../components/RegisterPoolPanel";

const PLAN_MAX_AGE_MS = 40000;
const BUFFER_LAMPORTS = 5000000n; // keep 0.005 SOL spare for fees

const sol = (lamports) =>
  (Number(lamports) / 1e9).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });


function tokenLabel(token) {
  if (!token) return "";
  const name = token.symbol ? `$${token.symbol}` : shorten(token.mint, 4, 4);
  return `${name} · ${token.uiAmount.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
}

export default function Liquidity({ walletTokens, initialMint, onNavigate }) {
  const { connection } = useConnection();
  const { publicKey, connected, wallet, signAllTransactions, signTransaction, sendTransaction, signMessage } = useWallet();
  const { open: openConnect } = useConnectSheet();
  const notify = useToast();
  const { lamports: walletLamports, error: balanceError, loading: balanceLoading, refresh: retryBalance } = useSolBalance();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errInfo, setErrInfo] = useState(null);
  const [diag, setDiag] = useState(null);
  const [selfTest, setSelfTest] = useState(null);
  const [selfTestBusy, setSelfTestBusy] = useState(false);
  const [budgetTest, setBudgetTest] = useState(null);
  const [budgetTestBusy, setBudgetTestBusy] = useState(false);
  const [signOnlyResult, setSignOnlyResult] = useState(null);
  const [stage, setStage] = useState("");
  const [plan, setPlan] = useState(null);
  // A sign-only result belongs to the plan it was run on.
  useEffect(() => {
    setSignOnlyResult(null);
  }, [plan?.builtAt]);
  // Chosen by the user after a failure; never switched automatically.
  const [signMethod, setSignMethod] = useState("sign");

  // Create pool
  const [selectedMint, setSelectedMint] = useState(initialMint || "");
  const [percent, setPercent] = useState("");
  const [tokenAmount, setTokenAmount] = useState("");
  const [solAmount, setSolAmount] = useState("");

  // Launched pools (stored list is only a list of things to re-verify on-chain)
  const owner = publicKey ? publicKey.toBase58() : "";

  // A reviewed transaction was built for ONE wallet. If the wallet disconnects or switches, drop the review and any
  // old error so nothing built for the previous wallet can be confirmed.
  useEffect(() => {
    setPlan(null);
    setError("");
    setErrInfo(null);
    setDiag(null);
  }, [owner]);
  const [recordsVersion, setRecordsVersion] = useState(0);
  const records = useMemo(
    () => (owner ? loadPoolRecords().filter((r) => r.owner === owner) : []),
    [owner, recordsVersion]
  );
  const [verifiedMap, setVerifiedMap] = useState({});
  const [managing, setManaging] = useState("");
  const [adding, setAdding] = useState("");
  const [attemptTick, setAttemptTick] = useState(0); // bumps when a withdrawal record changes
  const [showCreate, setShowCreate] = useState(false);
  const verifyRun = useRef(0);
  const poolBusyRef = useRef(false); // synchronous guard: two quick taps must not start two pool builds/signing prompts
  const launch = useActiveLaunch(owner);

  // Lifecycle sync from CHAIN-verified pool data. Creating a pool moves the launch to
  // liquidity_created but keeps the wallet locked; a pool that is verifiably drained on-chain
  // completes it. (BALNEX's own removal flow completes it too: see handleWithdrawn.)
  useEffect(() => {
    if (!launch) return;
    const rec = records.find((r) => r.mint === launch.mint);
    const v = rec ? verifiedMap[rec.poolId] : null;
    if (!rec || !v) return;
    // A pool found by on-chain discovery only counts for this launch if this wallet created it.
    if (rec.discovered && rec.poolCreator !== rec.owner) return;
    // Devnet: a recovery record from this flow without the reviewed pool details can never advance the lifecycle.
    if (CLUSTER === "devnet" && isRecoveryRecord(rec) && !rec.expectedPool) return;
    if (launch.status === "launch_pending" && v.status === "verified") {
      markLiquidityCreated(launch.wallet, launch.mint, {
        poolId: rec.poolId,
        lpMint: v.lpMint,
        creationSignature: rec.signature,
        tokenDeposited: rec.tokenDeposited,
        solDeposited: rec.solDeposited,
      });
    } else if (launch.status === "liquidity_created" && v.status === "emptied") {
      markLiquidityRemoved(launch.wallet, launch.mint, null, { reason: "pool_emptied_on_chain" });
    } else if (launch.status === "liquidity_created") {
      // Works after a refresh too: a withdrawal VERIFIED on-chain (persisted record) plus a freshly read
      // zero LP balance across all of the wallet's accounts. Partial withdrawals leave LP > 0 and never unlock.
      const attempt = getRemoveAttemptToShow(launch.wallet, rec.poolId);
      if (canUnlockLaunch({ attempt, verifiedStatus: v.status, totalLpRaw: v.lpRaw })) {
        if (markLiquidityRemoved(launch.wallet, launch.mint, attempt.signature, { poolId: rec.poolId, reason: "withdrawal_verified", lastValidBlockHeight: attempt.lastValidBlockHeight ?? undefined })) {
          savePoolRecord({ ...rec, removalSignature: attempt.signature, removedAt: Date.now() });
          setRecordsVersion((n) => n + 1);
        }
      }
    }
  }, [launch, records, verifiedMap, attemptTick]);

  useEffect(() => {
    const bump = () => setAttemptTick((n) => n + 1);
    for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.addEventListener(name, bump);
    return () => {
      for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.removeEventListener(name, bump);
    };
  }, []);

  // After a refresh or an interrupted confirmation: ask the chain about any unresolved withdrawal once
  // (read-only). It never sends anything and never concludes failure from a lookup error.
  useEffect(() => {
    if (!publicKey) return undefined;
    let cancelled = false;
    (async () => {
      for (const rec of records) {
        const saved = getUnresolvedRemove(owner, rec.poolId);
        if (!saved) continue;
        try {
          const settled = await resolveRemoveAttempt(connection, saved, {
            readLpRaw: async () => (await readLpAccounts(connection, publicKey, saved.lpMint)).withdrawableRaw,
          });
          if (!cancelled && settled.status !== saved.status) updateRemoveAttempt(owner, rec.poolId, { status: settled.status, pending: Boolean(settled.pending) });
        } catch (err) {
          console.warn("Couldn't settle the withdrawal attempt yet:", err);
        }
        // Same read-only check for an interrupted deposit, so the Remove/Add cross-guard can clear itself.
        const savedAdd = getUnresolvedAdd(owner, rec.poolId);
        if (!savedAdd) continue;
        try {
          const settled = await resolveAddAttempt(connection, savedAdd, {
            readLpRaw: () => readTokenBalanceRaw(connection, publicKey, savedAdd.lpMint),
          });
          if (!cancelled && settled.status !== savedAdd.status) {
            updateAddAttempt(owner, rec.poolId, { status: settled.status, ...(settled.received ? { received: String(settled.received) } : {}) });
          }
        } catch (err) {
          console.warn("Couldn't settle the deposit attempt yet:", err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [owner, records, connection, publicKey]);

  const usable = useMemo(
    // Token-2022 and unverified mints are excluded: pool creation here is only built for classic SPL tokens.
    () => walletTokens.tokens.filter((token) => token.raw > 0n && token.mint !== WSOL_MINT && !token.manageNote),
    [walletTokens.tokens]
  );
  const excludedCount = useMemo(
    () => walletTokens.tokens.filter((token) => token.raw > 0n && token.mint !== WSOL_MINT && token.manageNote).length,
    [walletTokens.tokens]
  );
  const selected = usable.find((token) => token.mint === selectedMint) || null;

  useEffect(() => {
    if (initialMint) setSelectedMint(initialMint);
  }, [initialMint]);

  useEffect(() => {
    if (!selectedMint && usable.length > 0) setSelectedMint(usable[0].mint);
  }, [selectedMint, usable]);

  function pickPercent(value) {
    if (!selected) return;
    setPercent(String(value));
    setTokenAmount(fromRawUnits((selected.raw * BigInt(value)) / 100n, selected.decimals));
  }

  async function getRaydium() {
    return loadRaydium({ connection, publicKey, signAllTransactions });
  }

  // Re-verify one record against the chain and the connected wallet.
  const verifyOne = useCallback(
    async (record) => {
      const result = await verifyPool({
        connection,
        owner: publicKey,
        record,
        getRaydium: () => loadRaydium({ connection, publicKey, signAllTransactions }),
        strongVerify: CLUSTER === "devnet" ? (args) => verifyPoolStrong({ ...args, decodePool: decodePoolState }) : null,
        requireStrong: CLUSTER === "devnet",
      });
      return result;
    },
    [connection, publicKey, signAllTransactions]
  );

  // On connect, wallet switch, refresh, or a new record: re-verify everything for this wallet.
  useEffect(() => {
    const run = ++verifyRun.current;
    setVerifiedMap({});
    setManaging("");
    setAdding("");
    if (!publicKey) return undefined;

    (async () => {
      for (const record of records) {
        const result = await verifyOne(record);
        if (verifyRun.current !== run) return;
        setVerifiedMap((prev) => ({ ...prev, [record.poolId]: result }));
      }
    })();
    return () => {
      verifyRun.current += 1;
    };
  }, [owner, records, verifyOne]);

  // Once the chain confirms a pool that was saved at submission time, it becomes a normal record.
  useEffect(() => {
    let changed = false;
    for (const rec of records) {
      const status = verifiedMap[rec.poolId]?.status;
      if (isRecoveryRecord(rec) && (status === "verified" || status === "emptied")) {
        markPoolRecord(rec.poolId, rec.owner, { recovery: undefined, blockhash: undefined });
        changed = true;
      }
    }
    if (changed) setRecordsVersion((v) => v + 1);
  }, [records, verifiedMap]);

  const [refreshingAll, setRefreshingAll] = useState(false);
  // Re-reads every listed pool from the chain, one after another, using the existing per-pool re-check.
  async function refreshAllPools() {
    setRefreshingAll(true);
    try {
      for (const record of records) await refreshPool(record);
    } finally {
      setRefreshingAll(false);
    }
  }

  async function refreshPool(record) {
    const result = await verifyOne(record);
    setVerifiedMap((prev) => ({ ...prev, [record.poolId]: result }));
    return result;
  }

  // Called after a withdrawal transaction CONFIRMED. The wallet unlocks only if the chain now
  // shows this wallet holds no LP tokens for the pool (a full removal). Partial removals keep
  // the lock because liquidity is still in the pool.
  async function handleWithdrawn(record, signature) {
    const result = await refreshPool(record);
    // Unlock only on a verified withdrawal record AND an independently read zero LP balance.
    const closed = canUnlockLaunch({
      attempt: getRemoveAttemptToShow(record.owner, record.poolId),
      verifiedStatus: result.status,
      totalLpRaw: result.lpRaw,
    });
    if (!closed) {
      notify("Withdrawal confirmed. Some liquidity remains, so your launch stays active until all of it is removed.", "info");
      return;
    }
    savePoolRecord({ ...record, removalSignature: signature, removedAt: Date.now() });
    markLiquidityRemoved(record.owner, record.mint, signature, { poolId: record.poolId, lastValidBlockHeight: getRemoveAttemptToShow(record.owner, record.poolId)?.lastValidBlockHeight ?? undefined });
    setRecordsVersion((v) => v + 1);
    notify("All liquidity removed and confirmed on-chain. You can create your next token.", "success");
  }

  function forget(record) {
    deletePoolRecord(record.poolId, record.owner);
    setRecordsVersion((v) => v + 1);
  }

  function clearFailure() {
    setError("");
    setErrInfo(null);
    setDiag(null);
  }

  function fail(err) {
    const { info, diag: d } = toFailure(err);
    setErrInfo(info);
    setDiag(d);
    setError("");
    notify("Transaction did not complete. See details below.", "error");
  }

  // Signs (never sends) harmless self-transfers, legacy then V0, to show what this wallet can sign.
  async function handleWalletSelfTest() {
    if (selfTestBusy) return;
    setSelfTestBusy(true);
    setSelfTest(null);
    try {
      // The Raydium SDK's own default Devnet lookup table (hardcoded in the SDK); only meaningful on Devnet.
      const lookupTable = CLUSTER === "devnet" ? new PublicKey("EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq") : undefined;
      setSelfTest(await runWalletSelfTest({ connection, publicKey, signTransaction, cluster: CLUSTER, lookupTable }));
    } finally {
      setSelfTestBusy(false);
    }
  }

  // Signs (never sends) three harmless self-transfers to see whether this wallet adds a priority fee. Devnet only.
  async function handleBudgetSelfTest() {
    if (budgetTestBusy) return;
    setBudgetTestBusy(true);
    setBudgetTest(null);
    try {
      setBudgetTest(await runBudgetSelfTest({ connection, publicKey, signTransaction, cluster: CLUSTER }));
    } finally {
      setBudgetTestBusy(false);
    }
  }

  // Step 1: read the mint, build the exact transaction, simulate it and show the full cost.
  async function buildCreatePlan(legacy = poolBuildsLegacyByDefault(CLUSTER)) {
    // Never build against an RPC endpoint that is on a different cluster than configured.
    await assertExpectedNetwork(connection);

    // A pool transaction submitted earlier for this token may still land (or already have).
    // Only a definitely-dead attempt (failed / expired) allows building another one.
    const earlier = loadPoolRecords().find((r) => r.owner === owner && r.mint === selected.mint && isRecoveryRecord(r));
    if (earlier) {
      const earlierResult = await verifyOne(earlier);
      setVerifiedMap((prev) => ({ ...prev, [earlier.poolId]: earlierResult }));
      if (!mayRebuildAfter(earlierResult.status)) {
        throw new StageError(
          "prepare",
          "An earlier pool transaction for this token may still land, or may already have. Recheck it in your pool list instead of creating another.",
          { submitted: false }
        );
      }
    }

    const mintInfo = await readMint(connection, selected.mint);
    // Validated again here, immediately before anything is built: no default amount is ever substituted.
    const solParsed = parseSolAmount(solAmount);
    if (!solParsed.ok) throw new StageError("prepare", solParsed.message, { submitted: false });
    const tokenParsed = parseAmount(tokenAmount, mintInfo.decimals);
    if (!tokenParsed.ok) throw new StageError("prepare", tokenParsed.error || "Enter a token amount.", { submitted: false });
    const tokenRaw = tokenParsed.raw;
    const solRaw = solParsed.lamports;
    if (tokenRaw > selected.raw) {
      throw new StageError("prepare", "You don't hold that many tokens.", { submitted: false });
    }

    const raydium = await getRaydium();
    const prepared = await prepareCreatePool(raydium, { mintInfo, tokenRaw, solRaw, legacy });
    const tx = prepared.built.transaction;
    if (!tx) {
      throw new StageError("prepare", "The Raydium SDK didn't return a transaction to sign.", { submitted: false });
    }

    // Idempotent creation: if this pool address already exists on-chain, never build another
    // initialization. (The address is derived from the token pair + fee config.)
    let existing = null;
    try {
      existing = await connection.getAccountInfo(new PublicKey(prepared.poolId), "confirmed");
    } catch (err) {
      throw new StageError("prepare", `Couldn't check whether this pool already exists (${err?.message || err}). Nothing was sent.`, { submitted: false, cause: err });
    }
    if (existing) {
      throw new StageError("prepare", "A pool for this token already exists on-chain, so BALNEX will not create another.", {
        submitted: false,
        poolExists: true,
        poolId: prepared.poolId,
        extra: { poolId: prepared.poolId },
      });
    }

    let inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
    if (inspection.problems.length) {
      throw new StageError("prepare", `Transaction check failed: ${inspection.problems.join(" ")}`, {
        submitted: false,
        inspection,
      });
    }

    let sim;
    try {
      sim = await simulateWithCost(connection, tx, publicKey);
    } catch (err) {
      if (err instanceof StageError) err.details = { ...err.details, inspection };
      throw err;
    }
    // BALNEX-owned compute budget (Devnet legacy only): the limit comes from the simulation above plus a safety margin,
    // is added as the first instruction(s) BEFORE the wallet sees the transaction, and the transaction is then
    // inspected and simulated again exactly as it will be signed. With instructions present Phantom does not add its own.
    let budget = null;
    if (legacy && CLUSTER === "devnet") {
      let units;
      try {
        units = limitFromSimulation(sim.unitsConsumed);
      } catch (err) {
        throw new StageError("simulation", err.message, { submitted: false, inspection });
      }
      applyComputeBudget(tx, { units, microLamports: PRIORITY_MICROLAMPORTS });
      budget = { units, microLamports: PRIORITY_MICROLAMPORTS, simulatedUnits: sim.unitsConsumed, marginPercent: MARGIN_PERCENT };
      inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
      if (inspection.problems.length) {
        throw new StageError("prepare", `Transaction check failed: ${inspection.problems.join(" ")}`, { submitted: false, inspection });
      }
      try {
        sim = await simulateWithCost(connection, tx, publicKey);
      } catch (err) {
        if (err instanceof StageError) err.details = { ...err.details, inspection };
        throw err;
      }
      budget.finalSimulatedUnits = sim.unitsConsumed;
    }
    // Diagnostic only (never blocks, never throws): decoded instructions, lookup-table state and the RPC's
    // fee estimate, kept with the inspection so a wallet failure can be analysed from "Technical details".
    inspection.detail = await describeTransaction(connection, tx, {
      expectedProgramId: prepared.programId,
      expected: { mint: selected.mint, tokenRaw, solRaw, poolId: prepared.poolId, lpMint: prepared.lpMint },
    });

    // The cluster's own estimate (base + any priority fee). If it can't be had, the review fails visibly instead of
    // showing an invented number, because the balance check below depends on it.
    const networkFee = await estimateNetworkFee(connection, tx);
    // Base + priority computed from the final message itself. With BALNEX's own budget it must equal the RPC's number.
    let local = null;
    try {
      local = describeFee(tx);
    } catch {
      local = null;
    }
    if (budget && local?.total !== networkFee) {
      throw new StageError("prepare", `The fee BALNEX computed from the transaction (${local?.total ?? "unknown"}) doesn't match the network's (${networkFee}). Nothing was sent.`, {
        submitted: false,
        feeMismatch: true,
        extra: { local, rpcFee: networkFee },
      });
    }
    if (budget && networkFee > MAX_NETWORK_FEE_LAMPORTS) {
      throw new StageError("prepare", `The network fee (${networkFee} lamports) is above BALNEX's ${MAX_NETWORK_FEE_LAMPORTS}-lamport safety ceiling. Nothing was signed or sent.`, { submitted: false, feeCapExceeded: true });
    }
    const split = local && local.total === networkFee ? local : null;

    const deposit = Number(solRaw);
    const poolFee = prepared.createPoolFeeLamports;
    const balance = await connection.getBalance(publicKey, "confirmed");
    // Every cost once: deposit, Raydium fee, rent (the rest of the simulated outflow) and the network fee.
    const cost = costBreakdown({ deposit, poolFee, outflow: sim.outflow, baseFee: split?.baseFee, priorityFee: split?.priorityFee, networkFee, balance });

    return {
      owner, // the wallet this review was built for
      builtAt: Date.now(),
      legacy,
      inspection,
      prepared,
      mintInfo,
      tokenRaw,
      solRaw,
      cost,
      budget,
      simLogs: sim.logs,
    };
  }

  // User-requested retry: rebuilds the pool transaction from fresh chain state and a fresh
  // blockhash and returns to the cost review. Nothing is signed until the user confirms again.
  async function handleRetryBuild({ legacy = poolBuildsLegacyByDefault(CLUSTER), method = "sign" } = {}) {
    if (busy || poolBusyRef.current) return;
    poolBusyRef.current = true;
    clearFailure();
    setPlan(null);
    if (!selected) {
      poolBusyRef.current = false;
      return;
    }
    setSignMethod(method);
    setBusy(true);
    setStage("Rebuilding from fresh on-chain data…");
    try {
      setPlan(await buildCreatePlan(legacy));
    } catch (err) {
      fail(err);
    } finally {
      poolBusyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  async function handleReviewPool() {
    if (busy || poolBusyRef.current) return;
    clearFailure();
    setPlan(null);
    setSignMethod("sign");

    // Not only a disabled button: the handler refuses a missing/invalid amount too.
    if (poolBlock) {
      setError(poolBlock);
      return;
    }

    if (!connected || !publicKey) {
      openConnect();
      return;
    }
    if (!selected) {
      setError("Choose a token from your wallet first.");
      return;
    }

    poolBusyRef.current = true;
    setBusy(true);
    setStage("Checking your token and simulating the pool…");
    try {
      const next = await buildCreatePlan();
      setPlan(next);
    } catch (err) {
      fail(err);
    } finally {
      poolBusyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // What blocks "Review pool cost" right now ("" = nothing). Same rules as the handler and the builder.
  const solCheck = evaluateSolAmount(solAmount, { balanceLamports: walletLamports, reserveLamports: BUFFER_LAMPORTS, requireBalance: connected });
  const tokenCheck = selected ? parseAmount(tokenAmount, selected.decimals) : null;
  let poolBlock = "";
  if (!solCheck.canProceed) poolBlock = solCheck.message;
  else if (!selected) poolBlock = "Choose a token from your wallet first.";
  else if (!tokenCheck.ok) poolBlock = tokenCheck.kind === "empty" ? "Enter a token amount to continue." : tokenCheck.error;
  else if (tokenCheck.raw > selected.raw) poolBlock = "You don't hold that many tokens.";

  // DIAGNOSTIC: asks the wallet to sign (never send) a COPY of the reviewed pool transaction and verifies what comes back.
  // Uses only signOnlyVerify, which cannot broadcast. Create Pool, the plan, the lifecycle lock and saved records are untouched.
  async function handleSignOnlyPool() {
    if (!plan || busy || poolBusyRef.current) return;
    if (!publicKey || plan.owner !== owner) {
      setPlan(null);
      return;
    }
    poolBusyRef.current = true;
    setBusy(true);
    setSignOnlyResult(null);
    try {
      if (!plan.budget || !plan.legacy || CLUSTER !== "devnet") {
        setSignOnlyResult({ mode: "sign-only", ok: false, broadcastAttempted: false, failure: { kind: "not-available", message: "Only the Devnet legacy pool transaction with BALNEX's compute budget can be checked this way." } });
        return;
      }
      await assertExpectedNetwork(connection);
      // A copy: the reviewed transaction itself is never given to the wallet by this diagnostic.
      const copy = Transaction.from(Buffer.from(plan.prepared.built.transaction.serialize({ requireAllSignatures: false, verifySignatures: false })));
      const report = await signOnlyVerify({
        connection,
        transaction: copy,
        signTransaction,
        expectedBudget: { units: plan.budget.units, microLamports: plan.budget.microLamports },
        reviewedFeeLamports: plan.cost.networkFee,
        maxFeeLamports: MAX_NETWORK_FEE_LAMPORTS,
        refreshBlockhash: true,
        onStage: (name) => setStage(name === "signing" ? "Waiting for your wallet to sign (nothing will be sent)…" : ""),
      });
      report.walletRoute = describeWalletRoute(wallet, { feePayer: publicKey.toBase58() });
      setSignOnlyResult(report);
    } catch (err) {
      setSignOnlyResult({ mode: "sign-only", ok: false, broadcastAttempted: false, failure: { kind: "error", message: err?.message || String(err) } });
    } finally {
      poolBusyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // Step 2: user confirmed the cost. Sign, send, confirm, verify.
  async function handleConfirmPool() {
    if (!plan || busy || poolBusyRef.current) return;
    // The review was built for one wallet; never sign it for another (or for none).
    if (!publicKey || plan.owner !== owner) {
      setPlan(null);
      return;
    }
    poolBusyRef.current = true;
    clearFailure();
    setBusy(true);
    let submittedSaved = false;

    try {
      let active = plan;
      if (Date.now() - plan.builtAt > PLAN_MAX_AGE_MS) {
        setStage("Refreshing the transaction…");
        active = await buildCreatePlan(plan.legacy);
        if (active.cost.total > plan.cost.total * 1.02 + 10000) {
          setPlan(active);
          throw new StageError("prepare", "The cost changed while you were reviewing. Check the updated total and confirm again.", {
            submitted: false,
          });
        }
        setPlan(active);
      }

      // Last check before the wallet is asked to sign: the amount being spent must still be a valid positive amount.
      try {
        assertPositiveLamports(active.solRaw, "SOL amount");
        assertPositiveLamports(active.tokenRaw, "token amount");
      } catch (err) {
        throw new StageError("prepare", err.message, { submitted: false });
      }
      // The balance is read again right now, immediately before the wallet is asked to sign. An unreadable balance is
      // never treated as enough: the attempt stops and nothing is sent.
      let liveBalance;
      try {
        liveBalance = await connection.getBalance(publicKey, "confirmed");
      } catch (err) {
        throw new StageError("prepare", `Couldn't read your SOL balance right before signing (${err?.message || err}). Nothing was sent. Try again.`, { submitted: false, cause: err });
      }
      if (BigInt(liveBalance) < BigInt(Math.ceil(active.cost.total)) + BUFFER_LAMPORTS) {
        const short = BigInt(Math.ceil(active.cost.total)) + BUFFER_LAMPORTS - BigInt(liveBalance);
        throw new StageError("prepare", `You need about ${sol(short)} more SOL to cover this pool.`, { submitted: false });
      }

      await assertExpectedNetwork(connection);
      if (CLUSTER === "devnet" && !expectedPoolFromInstructions(active.prepared.built.transaction.instructions, active.prepared.programId)) {
        throw new StageError("prepare", "The reviewed transaction has no recognisable pool instruction, so it can't be verified afterwards. Nothing was signed or sent.", { submitted: false });
      }

      const labels = {
        signing: "Waiting for your wallet to sign…",
        submitting: `Sending to ${clusterLabel()}…`,
        confirming: "Waiting for confirmation…",
      };
      labels["signing-alt"] = "Retrying with Phantom's sign-and-send…";
      const run = (transaction, inspection, transactionFormat, notes) =>
        signSendConfirm({
          connection,
          transaction,
          signTransaction,
          sendTransaction,
          context: {
            inspection,
            transactionFormat,
            fallbackNotes: notes,
            computeBudget: active.budget,
            walletRoute: describeWalletRoute(wallet, {
              feePayer: inspection?.feePayer ?? null,
              declared: {
                "@solana/web3.js": declaredDeps?.["@solana/web3.js"],
                "@solana/wallet-adapter-base": declaredDeps?.["@solana/wallet-adapter-base"],
                "@solana/wallet-adapter-react": declaredDeps?.["@solana/wallet-adapter-react"],
                "@solana/wallet-adapter-phantom": declaredDeps?.["@solana/wallet-adapter-phantom"],
              },
            }),
          },
          onStage: (name) => setStage(labels[name] || ""),
          method: signMethod,
          // Devnet legacy pool transactions get a fresh blockhash right before the wallet opens (slow mobile approvals).
          refreshBlockhash: active.legacy && CLUSTER === "devnet",
          reviewedFeeLamports: active.cost.networkFee,
          // Strict check (only with BALNEX's own compute budget): the wallet must sign exactly what was reviewed.
          enforceIntegrity: !!active.budget,
          expectedBudget: active.budget ? { units: active.budget.units, microLamports: active.budget.microLamports } : null,
          maxFeeLamports: active.budget ? MAX_NETWORK_FEE_LAMPORTS : null,
          // Saved AND read back before anything is broadcast (signature, pool, blockhash, last valid height, what was reviewed).
          // If storage refuses it, nothing is sent. An unclear send result keeps this record and is reconciled by signature.
          onBeforeSend: CLUSTER === "devnet"
            ? ({ signature: sig, blockhash, lastValidBlockHeight }) => {
                const expectedPool = expectedPoolFromInstructions(active.prepared.built.transaction.instructions, active.prepared.programId);
                // Never broadcast a transaction whose pool can't be verified strongly afterwards.
                if (!expectedPool) throw new Error("the reviewed transaction has no recognisable pool instruction");
                savePoolRecordDurably(
                  buildSubmittedRecord({
                    prepared: active.prepared,
                    owner: publicKey.toBase58(),
                    cluster: CLUSTER,
                    mint: selected.mint,
                    symbol: selected.symbol,
                    name: selected.name,
                    signature: sig,
                    blockhash,
                    lastValidBlockHeight,
                    expectedPool,
                    solRaw: active.solRaw,
                    tokenDeposited: fromRawUnits(active.tokenRaw, active.mintInfo.decimals),
                  })
                );
                submittedSaved = true;
              }
            : undefined,
          // Saved the moment the wallet-signed transaction is submitted, BEFORE confirmation and
          // verification, so a timeout or failed lookup can never make a possibly-landed pool
          // unrecoverable. It is marked as an unverified recovery record until the chain confirms it.
          onSubmitted: (sig, blockhash) => {
            try {
              savePoolRecord(
                buildSubmittedRecord({
                  prepared: active.prepared,
                  owner: publicKey.toBase58(),
                  cluster: CLUSTER,
                  mint: selected.mint,
                  symbol: selected.symbol,
                  name: selected.name,
                  signature: sig,
                  blockhash,
                  expectedPool: CLUSTER === "devnet" ? expectedPoolFromInstructions(active.prepared.built.transaction.instructions, active.prepared.programId) : null,
                  solRaw: active.solRaw,
                  tokenDeposited: fromRawUnits(active.tokenRaw, active.mintInfo.decimals),
                })
              );
              submittedSaved = true;
            } catch (saveErr) {
              console.warn("Couldn't save the pool recovery record:", saveErr);
            }
          },
        });

      // ONE wallet request. If it fails (including Phantom -32603) nothing is retried automatically;
      // the user chooses a retry, which rebuilds everything from fresh on-chain state.
      const { signature } = await run(active.prepared.built.transaction, active.inspection, active.legacy ? "legacy (no lookup table)" : "v0 + lookup table");

      setStage("Verifying the pool on-chain…");
      await verifyPoolAccount(connection, active.prepared.poolId, active.prepared.programId, signature);
      // Strong check BEFORE the record is marked verified or the lifecycle moves (Devnet): program owner, creator, AMM config,
      // mints, LP mint, vault addresses/owners/balances, reserves and LP supply, all against what the reviewed transaction fixed.
      if (CLUSTER === "devnet") {
        const expectedPool = expectedPoolFromInstructions(active.prepared.built.transaction.instructions, active.prepared.programId);
        if (!expectedPool || expectedPool.poolId !== active.prepared.poolId || expectedPool.lpMint !== active.prepared.lpMint) {
          throw new StageError("verification", "The reviewed transaction doesn't match the pool that was expected. The lifecycle was not advanced.", { submitted: true, signature, mismatch: true });
        }
        await verifyPoolStrong({
          connection,
          programId: active.prepared.programId,
          expected: { ...expectedPool, tokenMint: selected.mint, wsolMint: WSOL_MINT, solRaw: String(active.solRaw), tokenRaw: String(active.tokenRaw) },
          decodePool: decodePoolState,
          signature,
        });
      }

      const record = {
        poolId: active.prepared.poolId,
        owner: publicKey.toBase58(),
        cluster: CLUSTER,
        mint: selected.mint,
        symbol: selected.symbol || "",
        name: selected.name || "",
        signature,
        lpMint: active.prepared.lpMint,
        solDeposited: String(active.solRaw),
        tokenDeposited: fromRawUnits(active.tokenRaw, active.mintInfo.decimals),
        createdAt: Date.now(),
      };
      savePoolRecord(record);
      // Verified: drop the recovery marker left by the submission-time record.
      markPoolRecord(record.poolId, record.owner, { recovery: undefined, blockhash: undefined });
      // Update the EXISTING launch record for this mint in place (no second record).
      // The wallet stays locked; only confirmed liquidity removal unlocks it.
      markLiquidityCreated(publicKey.toBase58(), selected.mint, {
        poolId: record.poolId,
        lpMint: record.lpMint,
        creationSignature: signature,
        tokenDeposited: record.tokenDeposited,
        solDeposited: record.solDeposited,
      });
      setPlan(null);
      setShowCreate(false);
      setManaging("");
      setRecordsVersion((v) => v + 1);
      notify("Pool transaction confirmed. Verifying the pool on-chain…", "success");
      walletTokens.refresh();
    } catch (err) {
      // Expired while the wallet was open: nothing was sent. Drop the stale review; the user rebuilds and signs again by choice.
      if (err?.details?.staleAfterSigning) setPlan(null);
      if (submittedSaved) {
        // The transaction was submitted: keep it as a recovery record and stop offering this plan.
        setPlan(null);
        setShowCreate(false);
        setManaging("");
        setRecordsVersion((v) => v + 1);
      }
      fail(err);
    } finally {
      poolBusyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  if (!connected) {
    return (
      <section className="panel">
        <span className="eyebrow">RAYDIUM</span>
        <h2>Liquidity</h2>
        <p className="muted">Connect your wallet to launch a pool for your token.</p>
        <button className="primary" type="button" onClick={() => openConnect()}>
          Connect Wallet <span>→</span>
        </button>
      </section>
    );
  }

  const managingRecord = records.find((r) => r.poolId === managing);
  const managingVerified = managingRecord ? verifiedMap[managingRecord.poolId] : null;
  const fundablePools = records
    .map((record) => ({ record, verified: verifiedMap[record.poolId] }))
    .filter((entry) => entry.verified?.status === "verified");
  const addingActive = Boolean(adding) && fundablePools.length > 0;
  const showForm = (records.length === 0 || showCreate) && !addingActive;

  return (
    <section className="panel liquidity-theme">
      <div className="panel-top">
        <div>
          <span className="eyebrow">RAYDIUM CPMM · {CLUSTER.toUpperCase()}</span>
          <h2>{records.length ? "Your pools" : "Launch your pool"}</h2>
          <p className="muted">
            {records.length
              ? "Pool details are re-checked on-chain every time you open this page."
              : "Create a Raydium pool with your first liquidity deposit."}
          </p>
        </div>
        <div className="panel-icon">◈</div>
      </div>

      {launch && <LaunchCard launch={launch} />}

      {errInfo && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>{errInfo.title}</strong>
            <p>{errInfo.outcome}</p>
            <p>{errInfo.body}</p>
            {diag?.signature && (
              <p>
                <a href={`https://explorer.solana.com/tx/${diag.signature}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`} target="_blank" rel="noopener noreferrer">
                  View transaction ↗
                </a>
              </p>
            )}
            {diag?.extra?.poolId ? (
              <p>
                Existing pool:{" "}
                <a href={`https://explorer.solana.com/address/${diag.extra.poolId}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`} target="_blank" rel="noopener noreferrer">
                  {shorten(diag.extra.poolId, 6, 6)} ↗
                </a>
                . Use VERIFY STATUS in the banner above to restore it if it's yours.
              </p>
            ) : null}
            {diag?.stage === "signing" && (
              <div className="button-row">
                <button type="button" className="secondary-button compact" disabled={busy} onClick={() => handleRetryBuild({})}>
                  Rebuild and retry
                </button>
                {diag?.walletErrorCode === -32603 && (
                  <>
                    <button type="button" className="secondary-button compact" disabled={busy} onClick={() => handleRetryBuild({ method: "signAndSend" })}>
                      Rebuild, then use Phantom sign-and-send
                    </button>
                    <button type="button" className="secondary-button compact" disabled={busy} onClick={() => handleRetryBuild({ legacy: true })}>
                      Rebuild without lookup tables
                    </button>
                  </>
                )}
              </div>
            )}
            <Diagnostics data={diag} />
          </div>
        </div>
      )}

      {error && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Check your input</strong>
            <p>{error}</p>
          </div>
        </div>
      )}

      {records.length > 0 && (
        <div className="guided-step">
          {addingActive ? (
            <AddLiquidity
              pools={fundablePools}
              initialPoolId={adding}
              connection={connection}
              publicKey={publicKey}
              getRaydium={getRaydium}
              signTransaction={signTransaction}
              sendTransaction={sendTransaction}
              notify={notify}
              onBack={() => setAdding("")}
              onChanged={async (poolId) => {
                const rec = records.find((r) => r.poolId === poolId);
                if (rec) await refreshPool(rec);
              }}
            />
          ) : managingRecord && managingVerified?.status === "verified" ? (
            <RemoveLiquidity
              record={managingRecord}
              verified={managingVerified}
              connection={connection}
              publicKey={publicKey}
              getRaydium={getRaydium}
              signTransaction={signTransaction}
              sendTransaction={sendTransaction}
              notify={notify}
              onBack={() => setManaging("")}
              onChanged={(signature) => handleWithdrawn(managingRecord, signature)}
            />
          ) : managingRecord ? (
            <div className="guided-step" role="status" data-testid="remove-not-ready">
              <strong>{managingVerified ? "This pool can't be opened for removal right now" : "Checking the pool on-chain…"}</strong>
              <p className="helper">
                {managingVerified
                  ? `Removal only opens for a pool that verifies on-chain (status: ${managingVerified.status || "unknown"}). Nothing was sent. Recheck, or go back.`
                  : "Removal opens as soon as the pool has been verified on-chain. Nothing was sent."}
              </p>
              <div className="button-row">
                <button type="button" className="secondary-button compact" onClick={() => setManaging("")}>
                  Back
                </button>
                <button type="button" className="secondary-button compact" onClick={() => refreshPool(managingRecord)}>
                  Recheck
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="pools-head">
                <h3>Your Raydium Pools</h3>
                <button type="button" className="secondary-button compact" disabled={refreshingAll || busy} onClick={refreshAllPools}>
                  {refreshingAll ? "Refreshing…" : "↻ Refresh"}
                </button>
              </div>
              {records.map((record) => {
              const verified = verifiedMap[record.poolId];
              return (
                <PoolPanel
                  key={record.poolId}
                  record={record}
                  verified={verified}
                  onAdd={verified?.status === "verified" ? () => setAdding(record.poolId) : undefined}
                  onRemove={() => setManaging(record.poolId)}
                  onForget={() => forget(record)}
                  onRecheck={() => refreshPool(record)}
                />
              );
              })}
            </>
          )}

          {!managingRecord && !addingActive && (
            <button type="button" className="secondary-button" onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? "Hide pool creation" : "Launch another pool"}
            </button>
          )}
        </div>
      )}

      {owner && !managingRecord && !addingActive && <RegisterPoolPanel wallet={owner} signMessage={signMessage} records={records} notify={notify} />}

      {showForm && !managingRecord && (
        <div className="guided-step">
          {walletTokens.loading && usable.length === 0 ? (
            <div className="skeleton-list" aria-busy="true">
              <div className="skeleton" />
            </div>
          ) : usable.length === 0 ? (
            <div className="empty-state">
              <strong>No tokens to pool</strong>
              <p>Create a token first, or switch to a wallet that holds one.</p>
              {excludedCount > 0 && (
                <p className="helper">
                  {excludedCount} token{excludedCount === 1 ? "" : "s"} in your wallet can't be pooled here (Token-2022 or not verified). See My Tokens for details.
                </p>
              )}
              <button className="primary" type="button" onClick={() => onNavigate("create")}>
                Create a token <span>→</span>
              </button>
            </div>
          ) : (
            <>
              {excludedCount > 0 && (
                <p className="helper">
                  {excludedCount} token{excludedCount === 1 ? "" : "s"} in your wallet can't be pooled here (Token-2022 or not verified). See My Tokens for details.
                </p>
              )}
              <h3 className="form-heading">Create Pool</h3>
              <div className="field">
                <label htmlFor="pool-token">Select Token A</label>
                <select
                  id="pool-token"
                  value={selectedMint}
                  onChange={(e) => {
                    setSelectedMint(e.target.value);
                    setPercent("");
                    setTokenAmount("");
                  }}
                  disabled={busy}
                >
                  {usable.map((token) => (
                    <option key={token.mint} value={token.mint}>
                      {tokenLabel(token)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="pool-token-address">Token A address</label>
                <div id="pool-token-address" className="mint-address" data-testid="token-a-address">
                  {selected ? <code>{selected.mint}</code> : <span className="muted">Selected token mint address</span>}
                </div>
              </div>

              <div className="field">
                <label htmlFor="pool-token-amount">Amount Token A</label>
                <input
                  id="pool-token-amount"
                  inputMode="decimal"
                  placeholder="0.0"
                  value={tokenAmount}
                  disabled={busy || !!plan}
                  onChange={(e) => {
                    setTokenAmount(e.target.value);
                    setPercent("");
                  }}
                />
                <div className="liquidity-percentages" role="group" aria-label="Percentage of your Token A balance">
                  {[25, 50, 75, 90].map((value) => (
                    <button
                      type="button"
                      key={value}
                      className={percent === String(value) ? "liquidity-percentage selected" : "liquidity-percentage"}
                      aria-pressed={percent === String(value)}
                      onClick={() => pickPercent(value)}
                      disabled={busy || !!plan || !selected}
                    >
                      {value}%
                    </button>
                  ))}
                </div>
                <small className="helper">
                  {selected
                    ? `Percentages use your wallet balance of this token: ${fromRawUnits(selected.raw, selected.decimals)}.`
                    : "Your wallet balance of this token isn't available yet, so the percentages are off."}
                </small>
              </div>

              <div className="field">
                <label htmlFor="pool-token-b">Select Token B</label>
                <select id="pool-token-b" value="SOL" disabled aria-describedby="pool-token-b-note">
                  <option value="SOL">SOL – Solana</option>
                </select>
                <small id="pool-token-b-note" className="helper">Pools here are always paired with SOL.</small>
              </div>

              <div className="field">
                <label htmlFor="pool-sol-amount">Amount Token B (SOL)</label>
                <div className="amount-input">
                  <input
                    id="pool-sol-amount"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={solAmount}
                    disabled={busy || !!plan}
                    onChange={(e) => setSolAmount(e.target.value)}
                  />
                  <span>SOL</span>
                </div>
              </div>

              <div className="pool-preview">
                <div>
                  <span>Pool type</span>
                  <strong>Raydium CPMM</strong>
                </div>
                <div>
                  <span>Token</span>
                  <strong>{tokenAmount || "0"}</strong>
                </div>
                <div>
                  <span>SOL</span>
                  <strong>{solAmount || "0"}</strong>
                </div>
              </div>

              {plan ? (
                <div className="cost-box">
                  <strong>Full cost before you approve</strong>
                  <dl className="cost-list">
                    <dt>Liquidity deposit (goes into the pool)</dt>
                    <dd>{sol(plan.cost.deposit)} SOL</dd>
                    <dt>Raydium pool creation fee</dt>
                    <dd>{sol(plan.cost.poolFee)} SOL</dd>
                    <dt>Account rent for the new pool accounts (est.)</dt>
                    <dd>{sol(plan.cost.rent)} SOL</dd>
                    {plan.cost.baseFee != null ? (
                      <>
                        <dt>Network fee: base</dt>
                        <dd>{sol(plan.cost.baseFee)} SOL</dd>
                        <dt>Network fee: priority</dt>
                        <dd>{sol(plan.cost.priorityFee)} SOL</dd>
                      </>
                    ) : (
                      <>
                        <dt>Network fee</dt>
                        <dd>{sol(plan.cost.networkFee)} SOL</dd>
                      </>
                    )}
                    <dt className="total">Total leaving your wallet</dt>
                    <dd className="total">≈ {sol(plan.cost.total)} SOL</dd>
                    <dt>Your balance</dt>
                    <dd>{sol(plan.cost.balance)} SOL</dd>
                  </dl>
                  <p className="helper">
                    Tokens deposited: {fromRawUnits(plan.tokenRaw, plan.mintInfo.decimals)} (token has{" "}
                    {plan.mintInfo.decimals} decimals). The simulation succeeded, so nothing has been sent yet.
                  </p>
                  {BigInt(plan.cost.balance) < BigInt(Math.ceil(plan.cost.total)) + BUFFER_LAMPORTS && (
                    <p className="helper">
                      You need about{" "}
                      {sol(BigInt(Math.ceil(plan.cost.total)) + BUFFER_LAMPORTS - BigInt(plan.cost.balance))} more SOL.
                    </p>
                  )}
                  <div className="button-row">
                    <button className="secondary-button" type="button" disabled={busy} onClick={() => setPlan(null)}>
                      Edit
                    </button>
                    <button className="primary" type="button" disabled={busy || BigInt(plan.cost.balance) < BigInt(Math.ceil(plan.cost.total)) + BUFFER_LAMPORTS} onClick={handleConfirmPool}>
                      {busy ? stage || "Working…" : "Confirm and open wallet"}
                    </button>
                  </div>
                  {CLUSTER === "devnet" && plan.budget && plan.legacy && (
                    <div className="diagnostics-inline">
                      <button className="secondary-button compact" type="button" disabled={busy} onClick={handleSignOnlyPool}>
                        Diagnostic: sign this pool transaction (sign only, never sent)
                      </button>
                      <p className="helper">Asks your wallet to sign a copy of the transaction above and checks what comes back. Nothing is sent and no pool is created.</p>
                      {signOnlyResult && (
                        <div role="status">
                          <p>
                            <strong>{signOnlyResult.ok ? "Signed and verified. Nothing was sent." : `Not accepted: ${signOnlyResult.failure?.message || "unknown reason"}`}</strong>
                          </p>
                          <ul className="helper">
                            <li>Wallet signed: {signOnlyResult.phantomSigned ? "yes" : "no"}</li>
                            <li>Message byte-for-byte identical: {signOnlyResult.messageByteIdentical == null ? "n/a" : signOnlyResult.messageByteIdentical ? "yes" : "NO"}</li>
                            <li>Instructions, original / signed: {signOnlyResult.originalInstructionCount ?? "n/a"} / {signOnlyResult.signedInstructionCount ?? "n/a"}</li>
                            <li>Network fee, expected / actual: {signOnlyResult.expectedFeeLamports ?? "n/a"} / {signOnlyResult.actualFeeLamports ?? "n/a"} lamports</li>
                            <li>Fee ceiling ({signOnlyResult.feeCeilingLamports ?? MAX_NETWORK_FEE_LAMPORTS}) before / after signing: {String(signOnlyResult.feeCeilingPassedBeforeSigning ?? "n/a")} / {String(signOnlyResult.feeCeilingPassedAfterSigning ?? "n/a")}</li>
                            <li>Valid signature returned: {signOnlyResult.validSignatureReturned == null ? "n/a" : signOnlyResult.validSignatureReturned ? "yes" : "NO"}</li>
                            <li>Broadcast attempted: NO</li>
                          </ul>
                          <Diagnostics data={signOnlyResult} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="notice">
                    <span className="notice-icon">ⓘ</span>
                    <div>
                      <strong>You'll see the full cost first</strong>
                      <p>
                        We simulate the pool, then show your liquidity deposit separately from Raydium's creation fee,
                        account rent and the network fee before your wallet opens.
                      </p>
                    </div>
                  </div>

                  <button className="primary create-pool-button" type="button" disabled={busy || Boolean(poolBlock)} onClick={handleReviewPool}>
                    {busy ? stage || "Checking…" : "Create Pool"}
                  </button>
                  {poolBlock && !busy && (
                    <small className="helper" role="status" data-testid="pool-block-reason">
                      {solCheck.kind === "balance_unknown" && balanceError ? `Couldn't read your SOL balance: ${balanceError}` : poolBlock}
                    </small>
                  )}
                  {solCheck.kind === "balance_unknown" && balanceError && !busy && (
                    <button className="secondary-button compact" type="button" data-testid="balance-retry" disabled={balanceLoading} onClick={retryBalance}>
                      {balanceLoading ? "Retrying…" : "Retry balance"}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      <PoolFinder
        connection={connection}
        publicKey={publicKey}
        records={records}
        onAdopt={(record) => {
          savePoolRecord(record);
          setRecordsVersion((n) => n + 1);
          notify("Pool saved. It is checked on-chain again before you can add or remove liquidity.", "success");
        }}
      />

      <details className="diagnostics">
        <summary>Wallet signing test (diagnostic, sends nothing)</summary>
        <p className="muted">
          Asks your wallet to sign five harmless 1-lamport self-transfers on {clusterLabel(CLUSTER)}: legacy, V0 without a lookup table, V0 with
          Raydium's Devnet lookup table, V0 with that table using an ordinary account, and a control V0 with the same extra account but no table. Signing only: they are never broadcast. You will see up to five approval prompts and no fee is charged. The report also lists which network BALNEX's own connection is on.
        </p>
        <button type="button" className="secondary-button compact" disabled={selfTestBusy || busy} onClick={handleWalletSelfTest}>
          {selfTestBusy ? "Waiting for your wallet…" : "Run wallet signing test"}
        </button>
        {selfTest && (
          <div role="status">
            {selfTest.ok ? (
              <>
                <p><strong>{selfTest.summary}</strong></p>
                <Diagnostics data={selfTest} />
              </>
            ) : (
              <p><strong>Test didn't run:</strong> {selfTest.reason} Nothing was asked of your wallet.</p>
            )}
          </div>
        )}
      </details>

      <details className="diagnostics">
        <summary>Priority-fee signing test (diagnostic, sends nothing, Devnet only)</summary>
        <p className="muted">
          Asks your wallet to sign three harmless 1-lamport self-transfers: compute limit only, explicit price 0 + limit, and explicit price 1 + limit. It then
          compares what the wallet returned with what was prepared, to show whether the wallet adds its own priority fee. Signing only: nothing is broadcast.
          You will see three wallet prompts; approve each to finish the test.
        </p>
        <button type="button" className="secondary-button compact" disabled={budgetTestBusy || busy || CLUSTER !== "devnet"} onClick={handleBudgetSelfTest}>
          {budgetTestBusy ? "Waiting for your wallet…" : "Run priority-fee signing test"}
        </button>
        {budgetTest && (
          <div role="status">
            {budgetTest.ok ? (
              <>
                <p><strong>{budgetTest.summary}</strong></p>
                <Diagnostics data={budgetTest} />
              </>
            ) : (
              <p><strong>Test didn't run:</strong> {budgetTest.reason} Nothing was asked of your wallet.</p>
            )}
          </div>
        )}
      </details>
    </section>
  );
}
