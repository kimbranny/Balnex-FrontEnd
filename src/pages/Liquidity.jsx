import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useConnectSheet } from "../components/WalletSheet";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { useToast } from "../components/Toast";
import { CLUSTER, ENDPOINT, RPC_CONFIG, WSOL_MINT } from "../config";
import Diagnostics from "../components/Diagnostics";
import LaunchCard from "../components/LaunchCard";
import PoolPanel from "../components/PoolPanel";
import { markLiquidityCreated, markLiquidityRemoved, useActiveLaunch } from "../lib/launch";
import AddLiquidity from "../components/AddLiquidity";
import { createPoolPreview, fmtAmount } from "../lib/poolMetrics";
import RemoveLiquidity from "../components/RemoveLiquidity";
import { deletePoolRecord, loadPoolRecords, savePoolRecord, verifyPool } from "../lib/pools";
import { finalizeLegacyTransaction } from "../lib/txPrepare";
import { loadRaydium, prepareCreatePool, readMint } from "../lib/raydium";
import { checkGenesis } from "../lib/rpcConfig";
import { classifyRpcError, describeEndpoint, rpcStats, startRpcTrace } from "../lib/rpc";
import {
  StageError,
  inspectTransaction,
  messageOf,
  signSendConfirm,
  simulateWithCost,
  toFailure,
  verifyPoolAccount,
} from "../lib/txRunner";
import { fromRawUnits, shorten, toRawUnits } from "../lib/utils";

const SELF_TEST_CASES = [
  { id: "legacy-confirmed", label: "Legacy message, confirmed blockhash", version: "legacy", commitment: "confirmed" },
  { id: "v0-confirmed", label: "V0 message, confirmed blockhash", version: "v0", commitment: "confirmed" },
  { id: "v0-finalized", label: "V0 message, finalized blockhash", version: "v0", commitment: "finalized" },
  // Bisect cases: re-sign pieces of the LAST built pool transaction (never sent). Run "Review pool
  // cost" first so there is a transaction to split.
  { id: "pool-all-static", label: "Pool tx: all instructions, V0 without lookup table", version: "v0", commitment: "confirmed", pool: "all" },
  { id: "pool-sdk-path", label: "Pool tx: exact transaction via signAllTransactions (the Raydium SDK's own signing path)", version: "v0", commitment: "confirmed", pool: "sdk" },
  { id: "pool-budget", label: "Pool tx: legacy + our own compute-budget instructions (so Phantom adds none)", version: "legacy", commitment: "confirmed", pool: "budget" },
  { id: "pool-wsol-only", label: "Pool tx: only the SOL wrap/unwrap instructions", version: "v0", commitment: "confirmed", pool: "wsol" },
  { id: "pool-raydium-only", label: "Pool tx: only the Raydium instruction (with its lookup table)", version: "v0", commitment: "confirmed", pool: "raydium" },
];
const BASE_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
]);
// A Solana blockhash only lives ~60-90s and the SDK's one may already be several seconds old when the
// plan is built, so a plan is reused for at most this long (and is also re-checked against the chain).
const PLAN_MAX_AGE_MS = 15000;
// Pool transactions are built as LEGACY messages (no address lookup table) by default. Evidence so
// far: Phantom signs plain legacy and V0 transfers on this deployment, but rejects the Raydium V0 +
// lookup-table pool transaction with -32603 after reporting "Couldn't fetch network fee". Whether the
// lookup table is the cause is UNVERIFIED; legacy is simply the format with fewer moving parts, it
// fits comfortably (about 0.9 KB of 1232), and V0 stays available as an explicit user-chosen retry.
const DEFAULT_LEGACY = true;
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
  const { publicKey, connected, signAllTransactions, signTransaction, sendTransaction } = useWallet();
  const { open: openConnect } = useConnectSheet();
  const notify = useToast();

  const [busy, setBusy] = useState(false);
  // Synchronous guard: state updates are async, so a fast double-click could otherwise start two
  // preparations before `busy` renders. Only one preparation can run at a time.
  const preparing = useRef(false);
  const lastPoolTx = useRef(null); // last built pool transaction, only for the sign-only bisect tests
  // After an RPC rate limit the user must wait before preparing again (no automatic restart).
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [clockNow, setClockNow] = useState(Date.now());
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return undefined;
    const id = setInterval(() => setClockNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [cooldownUntil]);
  const cooldownSec = Math.max(0, Math.ceil((cooldownUntil - clockNow) / 1000));
  const [error, setError] = useState("");
  const [errInfo, setErrInfo] = useState(null);
  const [diag, setDiag] = useState(null);
  const [stage, setStage] = useState("");
  const [plan, setPlan] = useState(null);
  // Chosen by the user after a failure; never switched automatically.
  const [signMethod, setSignMethod] = useState("sign");

  // Create pool
  const [selectedMint, setSelectedMint] = useState(initialMint || "");
  const [percent, setPercent] = useState("");
  const [tokenAmount, setTokenAmount] = useState("");
  const [solAmount, setSolAmount] = useState("");

  // Launched pools (stored list is only a list of things to re-verify on-chain)
  const owner = publicKey ? publicKey.toBase58() : "";
  const [recordsVersion, setRecordsVersion] = useState(0);
  const records = useMemo(
    () => (owner ? loadPoolRecords().filter((r) => r.owner === owner) : []),
    [owner, recordsVersion]
  );
  const [verifiedMap, setVerifiedMap] = useState({});
  const [managing, setManaging] = useState("");
  const [adding, setAdding] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [selfTestCase, setSelfTestCase] = useState("v0-confirmed");
  const verifyRun = useRef(0);
  const launch = useActiveLaunch(owner);

  // Lifecycle sync from CHAIN-verified pool data. Creating a pool moves the launch to
  // liquidity_created but keeps the wallet locked; a pool that is verifiably drained on-chain
  // completes it. (BALNEX's own removal flow completes it too: see handleWithdrawn.)
  useEffect(() => {
    if (!launch) return;
    const rec = records.find((r) => r.mint === launch.mint);
    const v = rec ? verifiedMap[rec.poolId] : null;
    if (!rec || !v) return;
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
    }
  }, [launch, records, verifiedMap]);

  const usable = useMemo(
    () => walletTokens.tokens.filter((token) => token.raw > 0n && token.mint !== WSOL_MINT),
    [walletTokens.tokens]
  );
  const selected = usable.find((token) => token.mint === selectedMint) || null;
  const createPreview = selected
    ? createPoolPreview({ tokenAmount, solAmount, balanceUi: Number(fromRawUnits(selected.raw, selected.decimals)) })
    : null;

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
    const closed = (result.status === "verified" || result.status === "emptied") && result.lpRaw === 0n;
    if (!closed) {
      notify("Withdrawal confirmed. Some liquidity remains, so your launch stays active until all of it is removed.", "info");
      return;
    }
    savePoolRecord({ ...record, removalSignature: signature, removedAt: Date.now() });
    markLiquidityRemoved(record.owner, record.mint, signature, { poolId: record.poolId });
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

  // Diagnostics. Neither test sends anything, creates a pool or moves funds.
  // 1) RPC test: NO wallet prompt. One blockhash request through the shared rate-limited client.
  async function handleRpcTest() {
    const started = Date.now();
    let result;
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      result = { ok: true, ms: Date.now() - started, blockhash, lastValidBlockHeight, kind: "ok" };
    } catch (err) {
      result = { ok: false, ms: Date.now() - started, kind: classifyRpcError(err), message: err?.message || String(err) };
    }
    result.rpcStats = { ...rpcStats };
    result.endpointHost = (() => { try { return new URL(ENDPOINT).host; } catch { return "unknown"; } })();
    setDiag((prev) => ({ ...(prev || {}), rpcTest: result }));
    notify(
      result.ok
        ? "RPC reachable: blockhash retrieved. No wallet prompt was opened."
        : result.kind === "rate_limit"
          ? "RPC rate limit (HTTP 429): this is the RPC endpoint, not Phantom."
          : "RPC request failed: this is the RPC endpoint, not Phantom.",
      result.ok ? "success" : "error"
    );
  }

  // 2) Wallet test: ONE user-initiated Phantom prompt for the selected case. Signs a 1-lamport
  // self-transfer and never sends it. The blockhash is fetched once; an RPC failure is reported as
  // an RPC failure and never reaches the wallet.
  async function handleWalletSelfTest() {
    if (!publicKey || !signTransaction) return;
    const c = SELF_TEST_CASES.find((x) => x.id === selfTestCase) || SELF_TEST_CASES[0];
    let blockhash;
    try {
      ({ blockhash } = await connection.getLatestBlockhash(c.commitment));
    } catch (err) {
      const kind = classifyRpcError(err);
      setDiag((prev) => ({ ...(prev || {}), walletSelfTest: [`${c.label}: NOT TESTED (RPC ${kind === "rate_limit" ? "rate limit, HTTP 429" : "request failed"}; the wallet was not opened)`] }));
      notify("RPC problem before signing: the wallet was not opened.", "error");
      return;
    }
    let line;
    let line0 = c.label;
    try {
      let versioned;
      if (c.pool === "sdk") {
        if (!lastPoolTx.current) throw new Error("Run Review pool cost first so there is a pool transaction to sign.");
        if (typeof signAllTransactions !== "function") throw new Error("This wallet has no signAllTransactions.");
        await signAllTransactions([lastPoolTx.current]);
        line = `${c.label}: Phantom signed OK (not sent)`;
        setDiag((prev) => ({ ...(prev || {}), walletSelfTest: [...(prev?.walletSelfTest || []), line] }));
        notify(line, "success");
        return;
      }
      if (c.pool) {
        const src = lastPoolTx.current;
        if (!src) throw new Error("Run Review pool cost first so there is a pool transaction to split.");
        // V0 transactions carry lookup tables inside their message; a legacy Transaction just lists instructions.
        let tables = [];
        let all;
        if (src.message?.addressTableLookups) {
          tables = (
            await Promise.all(src.message.addressTableLookups.map((l) => connection.getAddressLookupTable(l.accountKey).then((r) => r.value)))
          ).filter(Boolean);
          all = TransactionMessage.decompile(src.message, { addressLookupTableAccounts: tables }).instructions;
        } else {
          all = src.instructions;
        }
        const isRay = (ix) => !BASE_PROGRAMS.has(ix.programId.toBase58());
        let ixs = c.pool === "all" || c.pool === "budget" ? all : c.pool === "wsol" ? all.filter((ix) => !isRay(ix)) : all.filter(isRay);
        if (c.pool === "budget") {
          ixs = [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
            ...ixs,
          ];
        }
        const msg = new TransactionMessage({ payerKey: publicKey, recentBlockhash: blockhash, instructions: ixs });
        versioned = new VersionedTransaction(
          c.pool === "budget" ? msg.compileToLegacyMessage() : msg.compileToV0Message(c.pool === "raydium" ? tables : [])
        );
        line0 = `${c.label} [${ixs.length} instr, ${versioned.serialize().length} bytes]`;
      } else {
        const message = new TransactionMessage({
          payerKey: publicKey,
          recentBlockhash: blockhash,
          instructions: [SystemProgram.transfer({ fromPubkey: publicKey, toPubkey: publicKey, lamports: 1 })],
        });
        versioned = new VersionedTransaction(c.version === "v0" ? message.compileToV0Message() : message.compileToLegacyMessage());
      }
      const t0 = Date.now();
      await signTransaction(versioned);
      line = `${line0}: Phantom signed OK in ${((Date.now() - t0) / 1000).toFixed(1)}s (not sent)`;
    } catch (err) {
      line = `${line0}: PHANTOM FAILED (${err?.error?.code ?? err?.code ?? "?"} ${err?.error?.message || err?.message})`;
    }
    setDiag((prev) => ({ ...(prev || {}), walletSelfTest: [...(prev?.walletSelfTest || []), line] }));
    notify(line, line.includes("FAILED") ? "error" : "success");
  }

  // Step 1: read the mint, build the exact transaction, simulate it and show the full cost.
  async function buildCreatePlan(legacy = false) {
    const mintInfo = await readMint(connection, selected.mint);
    const tokenRaw = toRawUnits(tokenAmount, mintInfo.decimals);
    const solRaw = toRawUnits(solAmount, 9);

    if (tokenRaw <= 0n || solRaw <= 0n) {
      throw new StageError("prepare", "Enter a token amount and a SOL amount greater than zero.", { submitted: false });
    }
    if (tokenRaw > selected.raw) {
      throw new StageError("prepare", "You don't hold that many tokens.", { submitted: false });
    }

    const raydium = await getRaydium();
    const prepared = await prepareCreatePool(raydium, { mintInfo, tokenRaw, solRaw, legacy });
    const tx = prepared.built.transaction;
    lastPoolTx.current = tx || null;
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

    // A legacy build from the SDK carries no blockhash/fee payer yet; set them from the configured RPC.
    try {
      await finalizeLegacyTransaction(connection, tx, publicKey);
    } catch (err) {
      throw new StageError("prepare", `Couldn't get a recent blockhash for the transaction (${err?.message || err}). Nothing was sent.`, { submitted: false, cause: err });
    }

    const inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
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
    // Ask the configured RPC to price THIS message. messageOf() matters: a legacy Transaction has no
    // `.message`, so reading it directly silently fell back to the default. A null value means the node
    // doesn't know the message's blockhash (the same condition Phantom reports as "couldn't fetch fee").
    let networkFee = 5000;
    let feeLookup = "unavailable";
    try {
      const fee = await connection.getFeeForMessage(messageOf(tx), "confirmed");
      if (typeof fee?.value === "number") {
        networkFee = fee.value;
        feeLookup = "rpc";
      } else {
        feeLookup = "rpc-returned-null";
      }
    } catch (err) {
      feeLookup = `error: ${err?.message || err}`;
    }

    const deposit = Number(solRaw);
    const poolFee = prepared.createPoolFeeLamports;
    const outflow = sim.outflow ?? deposit + poolFee;
    const rent = Math.max(0, outflow - deposit - poolFee);
    const total = deposit + poolFee + rent + networkFee;
    const balance = await connection.getBalance(publicKey, "confirmed");

    return {
      builtAt: Date.now(),
      legacy,
      inspection,
      prepared,
      mintInfo,
      tokenRaw,
      solRaw,
      cost: { deposit, poolFee, rent, networkFee, total, balance, feeLookup },
      simLogs: sim.logs,
    };
  }

  // Runs buildCreatePlan while counting every RPC request it makes (per method), so a failure
  // reports real numbers. On a rate limit the error says so and starts a cooldown. Never retries
  // the preparation itself and never touches signing.
  async function buildCreatePlanTraced(legacy = false) {
    const trace = startRpcTrace();
    const info = () => ({
      ...trace.stop(),
      endpoint: describeEndpoint(ENDPOINT),
      build: import.meta.env.VITE_VERCEL_GIT_COMMIT_SHA || "unknown",
    });
    try {
      const plan = await buildCreatePlan(legacy);
      const rpc = info();
      console.log("[BALNEX] pool preparation RPC usage", rpc);
      return { ...plan, rpcUsage: rpc };
    } catch (err) {
      const rpc = info();
      const limited = rpc.rateLimited > 0 || classifyRpcError(err) === "rate_limit";
      console.error("[BALNEX] pool preparation failed; RPC usage", rpc);
      const wrapped =
        err instanceof StageError ? err : new StageError("prepare", err?.message || String(err), { submitted: false, cause: err });
      wrapped.details = { ...wrapped.details, submitted: false, rateLimited: limited, extra: { ...(wrapped.details?.extra || {}), rpc } };
      if (limited) {
        const wait = Math.max(30000, rpc.retryAfterMs || 0);
        setCooldownUntil(Date.now() + wait);
        setClockNow(Date.now());
      }
      throw wrapped;
    }
  }

  // User-requested retry: rebuilds the pool transaction from fresh chain state and a fresh
  // blockhash and returns to the cost review. Nothing is signed until the user confirms again.
  async function handleRetryBuild({ legacy = DEFAULT_LEGACY, method = "sign" } = {}) {
    if (busy || preparing.current || cooldownSec > 0) return;
    clearFailure();
    setPlan(null);
    if (!selected) return;
    setSignMethod(method);
    preparing.current = true;
    setBusy(true);
    setStage("Rebuilding from fresh on-chain data…");
    try {
      if (!(await rpcReadyForPool())) return;
      setPlan(await buildCreatePlanTraced(legacy));
    } catch (err) {
      fail(err);
    } finally {
      preparing.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // Pool preparation needs a real, correctly-configured RPC. Blocks (with a clear message) when the
  // endpoint is missing/invalid/wrong-network instead of silently using the public RPC.
  async function rpcReadyForPool() {
    if (!RPC_CONFIG.ready) {
      setError(RPC_CONFIG.message);
      return false;
    }
    const probe = await checkGenesis(connection, CLUSTER);
    if (!probe.ok && probe.kind === "wrong_network") {
      setError(probe.message);
      return false;
    }
    return true; // an unreachable/rate-limited RPC is reported by the build step itself, with counts
  }

  async function handleReviewPool() {
    if (preparing.current || cooldownSec > 0) return;
    clearFailure();
    setPlan(null);
    setSignMethod("sign");

    if (!connected || !publicKey) {
      openConnect();
      return;
    }
    if (!selected) {
      setError("Choose a token from your wallet first.");
      return;
    }

    preparing.current = true;
    setBusy(true);
    setStage("Checking your token and simulating the pool…");
    try {
      if (!(await rpcReadyForPool())) return;
      const next = await buildCreatePlanTraced(DEFAULT_LEGACY);
      setPlan(next);
    } catch (err) {
      fail(err);
    } finally {
      preparing.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // Step 2: user confirmed the cost. Sign, send, confirm, verify.
  async function handleConfirmPool() {
    if (!plan) return;
    clearFailure();
    setBusy(true);

    try {
      let active = plan;
      const bh = plan.prepared?.built?.transaction ? messageOf(plan.prepared.built.transaction).recentBlockhash : null;
      const bhValid = bh ? await connection.isBlockhashValid(bh, { commitment: "confirmed" }).then((r) => r.value).catch(() => null) : null;
      if (Date.now() - plan.builtAt > PLAN_MAX_AGE_MS || bhValid === false) {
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

      if (BigInt(active.cost.balance) < BigInt(Math.ceil(active.cost.total)) + BUFFER_LAMPORTS) {
        const short = BigInt(Math.ceil(active.cost.total)) + BUFFER_LAMPORTS - BigInt(active.cost.balance);
        throw new StageError("prepare", `You need about ${sol(short)} more SOL to cover this pool.`, { submitted: false });
      }

      const labels = {
        signing: "Waiting for your wallet to sign… approve within about 45 seconds",
        submitting: "Sending to Solana Devnet…",
        confirming: "Waiting for confirmation…",
      };
      labels["signing-alt"] = "Retrying with Phantom's sign-and-send…";
      const run = (transaction, inspection, transactionFormat, notes) =>
        signSendConfirm({
          connection,
          transaction,
          signTransaction,
          sendTransaction,
          context: { inspection, transactionFormat, fallbackNotes: notes },
          onStage: (name) => setStage(labels[name] || ""),
          method: signMethod,
        });

      // Stamp a fresh blockhash right before the wallet opens: the review, the cost check and the
      // simulation all happen before this, and a blockhash only lives about a minute.
      if (active.legacy) {
        try {
          await finalizeLegacyTransaction(connection, active.prepared.built.transaction, publicKey, { force: true });
        } catch (err) {
          throw new StageError("prepare", `Couldn't get a fresh blockhash before signing (${err?.message || err}). Nothing was sent.`, { submitted: false, cause: err });
        }
      }

      // ONE wallet request. If it fails (including Phantom -32603) nothing is retried automatically;
      // the user chooses a retry, which rebuilds everything from fresh on-chain state.
      const { signature } = await run(active.prepared.built.transaction, active.inspection, active.legacy ? "legacy (no lookup table)" : "v0 + lookup table");

      setStage("Verifying the pool on-chain…");
      await verifyPoolAccount(connection, active.prepared.poolId, active.prepared.programId, signature);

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
      fail(err);
    } finally {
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
  const addingRecord = records.find((r) => r.poolId === adding);
  const addingVerified = addingRecord ? verifiedMap[addingRecord.poolId] : null;
  const showForm = records.length === 0 || showCreate;

  return (
    <section className="panel">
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
                <button type="button" className="secondary-button compact" disabled={busy || cooldownSec > 0} onClick={() => handleRetryBuild({})}>
                  Rebuild and retry
                </button>
                {diag?.walletErrorCode === -32603 && (
                  <>
                    <button type="button" className="secondary-button compact" disabled={busy || cooldownSec > 0} onClick={() => handleRetryBuild({ method: "signAndSend" })}>
                      Rebuild, then use Phantom sign-and-send
                    </button>
                    {diag?.transactionFormat?.startsWith("legacy") ? (
                      <button type="button" className="secondary-button compact" disabled={busy || cooldownSec > 0} onClick={() => handleRetryBuild({ legacy: false })}>
                        Rebuild with lookup table (V0)
                      </button>
                    ) : (
                      <button type="button" className="secondary-button compact" disabled={busy || cooldownSec > 0} onClick={() => handleRetryBuild({ legacy: true })}>
                        Rebuild without lookup tables
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            <Diagnostics data={diag} />
            {(errInfo?.title === "Wallet signing failed" || diag?.extra?.walletEffects) && (
              <div className="metric-box">
                <strong>Diagnostics (nothing is sent)</strong>
                <button type="button" className="text-button" onClick={handleRpcTest}>
                  1. Test RPC / blockhash (no wallet prompt)
                </button>
                <label className="helper" htmlFor="selftest-case">
                  2. Test Phantom signing: opens ONE wallet prompt for the case you choose
                </label>
                <select id="selftest-case" value={selfTestCase} onChange={(e) => setSelfTestCase(e.target.value)}>
                  {SELF_TEST_CASES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <button type="button" className="text-button" onClick={handleWalletSelfTest}>
                  Sign selected test (one Phantom prompt, not sent)
                </button>
              </div>
            )}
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
          {addingRecord && addingVerified?.status === "verified" ? (
            <AddLiquidity
              record={addingRecord}
              verified={addingVerified}
              connection={connection}
              publicKey={publicKey}
              getRaydium={getRaydium}
              signTransaction={signTransaction}
              sendTransaction={sendTransaction}
              notify={notify}
              onBack={() => setAdding("")}
              onChanged={() => refreshPool(addingRecord)}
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
          ) : (
            records.map((record) => {
              const verified = verifiedMap[record.poolId];
              return (
                <PoolPanel
                  key={record.poolId}
                  record={record}
                  verified={verified}
                  onRemove={() => setManaging(record.poolId)}
                  onAdd={() => setAdding(record.poolId)}
                  onForget={() => forget(record)}
                  onRefresh={() => refreshPool(record)}
                />
              );
            })
          )}

          {!managingRecord && !addingRecord && (
            <button type="button" className="secondary-button" onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? "Hide pool creation" : "Launch another pool"}
            </button>
          )}
        </div>
      )}

      {showForm && !managingRecord && !addingRecord && (
        <div className="guided-step">
          {walletTokens.loading && usable.length === 0 ? (
            <div className="skeleton-list" aria-busy="true">
              <div className="skeleton" />
            </div>
          ) : usable.length === 0 ? (
            <div className="empty-state">
              <strong>No tokens to pool</strong>
              <p>Create a token first, or switch to a wallet that holds one.</p>
              <button className="primary" type="button" onClick={() => onNavigate("create")}>
                Create a token <span>→</span>
              </button>
            </div>
          ) : (
            <>
              <div className="field">
                <label htmlFor="pool-token">Token</label>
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
                <label htmlFor="pool-token-amount">Token amount</label>
                <div className="liquidity-percentages" role="group" aria-label="Percentage of your balance">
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
                <small className="helper">Percentages apply to your wallet balance of this token.</small>
              </div>

              <div className="field">
                <label htmlFor="pool-sol-amount">SOL amount</label>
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

              {createPreview && (
                <div className="notice">
                  <span className="notice-icon">ⓘ</span>
                  <div>
                    <strong>Starting price: {fmtAmount(createPreview.solPerToken, 10)} SOL per {selected?.symbol || "token"}</strong>
                    <p>
                      1 SOL = {fmtAmount(createPreview.tokensPerSol, 4)} {selected?.symbol || "tokens"}. The ratio you enter sets the
                      pool's opening price.
                      {createPreview.shareOfBalancePct != null && ` You're depositing ${fmtAmount(createPreview.shareOfBalancePct, 2)}% of your balance.`}{" "}
                      Estimated price impact of a 0.1 SOL buy: ≈ {fmtAmount(createPreview.impactPct, 2)}% (constant-product maths, before
                      trading fees).
                    </p>
                    {createPreview.warnings.map((w) => (
                      <p key={w}>
                        <strong>⚠ {w}</strong>
                      </p>
                    ))}
                  </div>
                </div>
              )}

              {plan ? (
                <div className="cost-box">
                  <strong>Full cost before you approve</strong>
                  <dl className="cost-list">
                    <dt>Liquidity deposit (goes into the pool)</dt>
                    <dd>{sol(plan.cost.deposit)} SOL</dd>
                    <dt>Raydium pool creation fee</dt>
                    <dd>{sol(plan.cost.poolFee)} SOL</dd>
                    <dt>Account rent (est., refundable only when accounts close)</dt>
                    <dd>{sol(plan.cost.rent)} SOL</dd>
                    <dt>Network fee</dt>
                    <dd>{sol(plan.cost.networkFee)} SOL</dd>
                    <dt className="total">Total leaving your wallet</dt>
                    <dd className="total">≈ {sol(plan.cost.total)} SOL</dd>
                    <dt>Your balance</dt>
                    <dd>{sol(plan.cost.balance)} SOL</dd>
                  </dl>
                  <dl className="cost-list">
                    <dt>Network</dt>
                    <dd>Solana {CLUSTER === "devnet" ? "Devnet" : "Mainnet"} (RPC verified)</dd>
                    <dt>Token mint</dt>
                    <dd>{plan.mintInfo.mint}</dd>
                    <dt>Pool address</dt>
                    <dd>{plan.prepared.poolId}</dd>
                    <dt>LP token mint (what you receive)</dt>
                    <dd>{plan.prepared.lpMint}</dd>
                    <dt>Transaction format</dt>
                    <dd>{plan.legacy ? "legacy (no lookup table)" : "v0 + lookup table"}</dd>
                  </dl>
                  {plan.cost.feeLookup !== "rpc" && (
                    <p className="helper">
                      The RPC could not price this transaction's network fee ({plan.cost.feeLookup}); a default estimate is
                      shown. Phantom reports the same problem when it can't fetch a fee.
                    </p>
                  )}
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
                    <button className="primary" type="button" disabled={busy} onClick={handleConfirmPool}>
                      {busy ? stage || "Working…" : "Confirm and open wallet"}
                    </button>
                  </div>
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

                  <button className="primary" type="button" disabled={busy || cooldownSec > 0} onClick={handleReviewPool}>
                    {busy ? stage || "Checking…" : cooldownSec > 0 ? `RPC cooling down (${cooldownSec}s)` : "Review pool cost"}
                    {!busy && <span> →</span>}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
