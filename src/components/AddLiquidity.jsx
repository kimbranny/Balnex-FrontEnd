import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CLUSTER, WSOL_MINT } from "../config";
import {
  ADD_SLIPPAGE_OPTIONS,
  addSlippageBps,
  classifyAddError,
  computePair,
  getAddAttemptToShow,
  isUnresolvedAdd,
  maxInputRaw,
  parseAmount,
  poolSides,
  rawToText,
  removeAddAttempt,
  resolveAddAttempt,
  shareAfter,
  sideLabel,
  submitAndVerifyAdd,
  updateAddAttempt,
  validateAdd,
  withCap,
} from "../lib/addLiquidity";
import { LIQUIDITY_ATTEMPT_EVENTS, otherFlowBlock } from "../lib/liquidityGuard";
import { assertExpectedNetwork, clusterLabel } from "../lib/network";
import { fetchPoolBalances, readTokenBalanceRaw } from "../lib/poolBalances";
import { loadPoolState, prepareAddLiquidity } from "../lib/raydium";
import { StageError, inspectTransaction, signSendConfirm, simulateWithCost, toFailure } from "../lib/txRunner";
import { explorerAddress, explorerTx, shorten } from "../lib/utils";
import Diagnostics from "./Diagnostics";

const PLAN_MAX_AGE_MS = 40000;
const fmt = (n, max = 6) => Number(n).toLocaleString(undefined, { maximumFractionDigits: max });
const solText = (lamports) => rawToText(BigInt(Math.max(0, Math.round(Number(lamports)))), 9);

const STATUS_COPY = {
  submitted: { badge: "Submitted, not verified", warn: true },
  confirmed: { badge: "Confirmed, LP not visible yet", warn: true },
  verified: { badge: "Verified", warn: false },
  failed: { badge: "Failed on-chain", warn: true },
  expired: { badge: "Expired, nothing added", warn: true },
};

// Add liquidity to an existing Raydium CPMM pool. Everything shown comes from the chain: reserves,
// supply and balances are read live, the second amount comes from the pool's own ratio, and the
// approve step is built from a transaction whose deposit instruction was checked against the preview.
export default function AddLiquidity({
  pools, // [{ record, verified }] BALNEX pools that verified on-chain
  initialPoolId,
  connection,
  publicKey,
  getRaydium,
  signTransaction,
  sendTransaction,
  notify,
  onBack,
  onChanged,
}) {
  const wallet = publicKey.toBase58();
  const [source, setSource] = useState(pools.length > 0 ? "mine" : "address");
  const [poolId, setPoolId] = useState(initialPoolId || pools[0]?.record.poolId || "");
  const [addressText, setAddressText] = useState("");

  const [state, setState] = useState(null); // loadPoolState result
  const [stateError, setStateError] = useState("");
  const [stateLoading, setStateLoading] = useState(false);
  const [balances, setBalances] = useState(null);
  const [balancesError, setBalancesError] = useState("");
  const [balancesLoading, setBalancesLoading] = useState(false);

  const [typedSide, setTypedSide] = useState("");
  const [amountText, setAmountText] = useState("");
  const [slippage, setSlippage] = useState(1);
  const [method, setMethod] = useState("sign"); // chosen by the user after a failure, never automatic

  const [review, setReview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [failure, setFailure] = useState(null);
  const [done, setDone] = useState(null);
  const [attempt, setAttempt] = useState(null);
  const [rechecking, setRechecking] = useState(false);
  const busyRef = useRef(false); // synchronous duplicate-submission guard
  const loadRun = useRef(0);
  // The parent recreates getRaydium on every render; a ref keeps the loaders from re-running.
  const getRaydiumRef = useRef(getRaydium);
  getRaydiumRef.current = getRaydium;

  // ---- persisted attempt for the selected pool (recovery) ----
  const [crossBlock, setCrossBlock] = useState("");
  const syncAttempt = useCallback(() => {
    setAttempt(poolId ? getAddAttemptToShow(wallet, poolId) : null);
    setCrossBlock(poolId ? otherFlowBlock("deposit", wallet, poolId) : "");
  }, [wallet, poolId]);
  useEffect(() => {
    syncAttempt();
    for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.addEventListener(name, syncAttempt);
    return () => {
      for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.removeEventListener(name, syncAttempt);
    };
  }, [syncAttempt]);

  // ---- pool state + balances ----
  const loadAll = useCallback(async () => {
    if (!poolId) return;
    const run = ++loadRun.current;
    setStateLoading(true);
    setBalancesLoading(true);
    setStateError("");
    setBalancesError("");
    let loaded = null;
    try {
      const raydium = await getRaydiumRef.current();
      loaded = await loadPoolState(raydium, connection, poolId);
      if (loadRun.current !== run) return;
      setState(loaded);
    } catch (err) {
      if (loadRun.current !== run) return;
      setState(null);
      setStateError(err instanceof StageError ? err.message : `Couldn't read this pool: ${err?.message || err}`);
    } finally {
      if (loadRun.current === run) setStateLoading(false);
    }
    if (!loaded) {
      if (loadRun.current === run) setBalancesLoading(false);
      return;
    }
    try {
      const next = await fetchPoolBalances(connection, publicKey, {
        mints: [loaded.poolInfo.mintA.address, loaded.poolInfo.mintB.address].filter((m) => m !== WSOL_MINT),
        lpMint: loaded.poolInfo.lpMint.address,
      });
      if (loadRun.current === run) setBalances(next);
    } catch (err) {
      // Never shown as zero: the balance is simply unknown.
      if (loadRun.current === run) {
        setBalances(null);
        setBalancesError(`Couldn't read your balances: ${err?.message || err}`);
      }
    } finally {
      if (loadRun.current === run) setBalancesLoading(false);
    }
  }, [poolId, connection, publicKey]);

  useEffect(() => {
    setState(null);
    setBalances(null);
    setReview(null);
    setFailure(null);
    setDone(null);
    setAmountText("");
    setTypedSide("");
    loadAll();
    return () => {
      loadRun.current += 1;
    };
  }, [loadAll]);

  const sides = useMemo(() => (state ? poolSides(state.poolInfo, WSOL_MINT) : null), [state]);

  // The typed side defaults to the non-SOL token (the user's token); they can flip it.
  useEffect(() => {
    if (!sides) return;
    setTypedSide((prev) => prev || (sides.A.isSol ? "B" : "A"));
  }, [sides]);

  const baseIn = typedSide === "A";
  const typed = sides && typedSide ? sides[typedSide] : null;
  const other = sides && typedSide ? sides[typedSide === "A" ? "B" : "A"] : null;
  const bps = addSlippageBps(slippage);
  const poolRaw = state ? { reserveA: state.reserveA, reserveB: state.reserveB, lpSupply: state.lpSupply } : null;

  // ---- live estimate while typing (exact BigInt math from the pool's raw reserves) ----
  const estimate = useMemo(() => {
    if (!typed || !poolRaw) return null;
    const parsed = parseAmount(amountText, typed.decimals);
    if (!parsed.ok) return { parsed };
    const pair = computePair({ ...poolRaw, inputRaw: parsed.raw, baseIn });
    if (!pair.ok) return { parsed, pairError: pair.error };
    const capIn = withCap(pair.inputRaw, bps);
    const capOther = withCap(pair.otherRaw, bps);
    const check = balances
      ? validateAdd({ sides, baseIn, inputRaw: pair.inputRaw, otherRaw: pair.otherRaw, capInRaw: capIn, capOtherRaw: capOther, balances })
      : null;
    return { parsed, pair, capIn, capOther, check };
  }, [typed, poolRaw, amountText, baseIn, bps, balances, sides]);

  const balanceOf = (side) => (side.isSol ? balances?.sol : balances?.tokens?.[side.mint]);
  const decimalsOf = (side) => side.decimals;
  const unresolved = isUnresolvedAdd(attempt);

  function chooseMax() {
    if (!balances || !sides || !poolRaw) return;
    const max = maxInputRaw({ pool: poolRaw, sides, baseIn, balances, bps });
    setAmountText(max > 0n ? rawToText(max, typed.decimals) : "");
    setReview(null);
  }

  // ---- review: builds the real transaction, checks it, simulates it ----
  async function handleReview() {
    if (busyRef.current || !estimate?.pair) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    setDone(null);
    setReview(null);
    try {
      // The handler re-parses the amount itself (never trusts that the button was enabled for this exact text).
      const reparsed = typed ? parseAmount(amountText, typed.decimals) : null;
      if (!reparsed?.ok) {
        throw new StageError("prepare", reparsed?.error || "Enter an amount to continue.", { submitted: false });
      }
      if (unresolved) {
        throw new StageError("prepare", "An earlier add to this pool is still unresolved. Recheck it before adding again.", { submitted: false });
      }
      const blockedByWithdrawal = otherFlowBlock("deposit", wallet, poolId);
      if (blockedByWithdrawal) throw new StageError("prepare", blockedByWithdrawal, { submitted: false });
      await assertExpectedNetwork(connection);
      setStage("Reading the pool…");
      const raydium = await getRaydium();
      const fresh = await fetchPoolBalances(connection, publicKey, {
        mints: [sides.A.mint, sides.B.mint].filter((m) => m !== WSOL_MINT),
        lpMint: state.poolInfo.lpMint.address,
      });
      setBalances(fresh);

      setStage("Building the transaction…");
      const prepared = await prepareAddLiquidity(raydium, { poolId, inputRaw: reparsed.raw, baseIn, slippagePercent: slippage });
      const { plan } = prepared;
      const tx = prepared.built.transaction;

      const check = validateAdd({
        sides,
        baseIn,
        inputRaw: plan.inputRaw,
        otherRaw: plan.otherRaw,
        capInRaw: plan.capInRaw,
        capOtherRaw: plan.capOtherRaw,
        balances: fresh,
      });
      if (!check.ok) {
        throw new StageError("prepare", check.problems.map((p) => p.message).join(" "), { submitted: false });
      }

      setStage("Inspecting the transaction…");
      const inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
      const diagnostics = {
        pool: poolId,
        cpmmProgram: prepared.programId,
        lpMint: state.poolInfo.lpMint.address,
        typedSide,
        inputRaw: String(plan.inputRaw),
        otherRaw: String(plan.otherRaw),
        lpRaw: String(plan.lpRaw),
        capInRaw: String(plan.capInRaw),
        capOtherRaw: String(plan.capOtherRaw),
        slippagePercent: slippage,
        method,
      };
      if (inspection.problems.length) {
        throw new StageError("prepare", `Transaction check failed: ${inspection.problems.join(" ")}`, { submitted: false, inspection, extra: diagnostics });
      }

      setStage("Simulating…");
      let sim;
      try {
        sim = await simulateWithCost(connection, tx, publicKey);
      } catch (simErr) {
        if (simErr instanceof StageError) simErr.details = { ...simErr.details, inspection, extra: diagnostics };
        throw simErr;
      }

      setState((prev) => (prev ? { ...prev, ...prepared.state } : prev));
      setReview({ prepared, plan, inspection, diagnostics, sim, balances: fresh, builtAt: Date.now() });
    } catch (err) {
      setFailure(failureView(err));
      notify("Couldn't prepare the transaction. Nothing was sent.", "error");
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // ---- approve: the only place the wallet is asked to sign ----
  async function handleApprove() {
    if (busyRef.current || !review) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    try {
      // Re-validated right before signing: both sides' amounts, and the SOL balance, against the built plan.
      const recheck = validateAdd({
        sides,
        baseIn: review.plan.baseIn,
        inputRaw: review.plan.inputRaw,
        otherRaw: review.plan.otherRaw,
        capInRaw: review.plan.capInRaw,
        capOtherRaw: review.plan.capOtherRaw,
        balances: review.balances,
      });
      if (!recheck.ok) {
        throw new StageError("prepare", recheck.problems.map((p) => p.message).join(" "), { submitted: false });
      }
      if (Date.now() - review.builtAt > PLAN_MAX_AGE_MS) {
        setReview(null);
        throw new StageError("prepare", "The preview is out of date (its blockhash may have expired). Review again; nothing was sent.", { submitted: false, staleBlockhash: true });
      }
      if (getAddAttemptToShow(wallet, poolId) && isUnresolvedAdd(getAddAttemptToShow(wallet, poolId))) {
        throw new StageError("prepare", "An earlier add to this pool is still unresolved. Recheck it before adding again.", { submitted: false });
      }
      const blockedByWithdrawal = otherFlowBlock("deposit", wallet, poolId);
      if (blockedByWithdrawal) throw new StageError("prepare", blockedByWithdrawal, { submitted: false });
      await assertExpectedNetwork(connection);

      // LP balance right before signing: the baseline for verifying the result.
      let lpBefore;
      try {
        lpBefore = await readTokenBalanceRaw(connection, publicKey, state.poolInfo.lpMint.address);
      } catch (err) {
        throw new StageError("prepare", `Couldn't read your LP balance before signing (${err?.message || err}). Nothing was sent.`, { submitted: false, cause: err });
      }

      const labels = { a: sideLabel(sides.A), b: sideLabel(sides.B) };
      const stageLabels = {
        signing: "Waiting for Phantom approval…",
        "signing-alt": "Waiting for Phantom sign-and-send…",
        submitting: "Sending…",
        confirming: "Waiting for confirmation…",
      };
      const tx = review.prepared.built.transaction;
      const { signature, received } = await submitAndVerifyAdd({
        connection,
        transaction: tx,
        signTransaction,
        sendTransaction,
        signSendConfirm: (args) => signSendConfirm({ ...args, context: { inspection: review.inspection, transactionFormat: review.inspection.version, extra: review.diagnostics } }),
        method,
        onStage: (name) => setStage(stageLabels[name] || ""),
        attemptFields: {
          wallet,
          poolId,
          mint: pools.find((p) => p.record.poolId === poolId)?.record.mint,
          lpMint: state.poolInfo.lpMint.address,
          plan: review.plan,
          labels,
          lpBefore,
          slippage,
        },
        blockhash: review.inspection.recentBlockhash,
        readLpRaw: () => readTokenBalanceRaw(connection, publicKey, state.poolInfo.lpMint.address),
      });

      setDone({ signature, received, symbolA: labels.a, symbolB: labels.b, plan: review.plan });
      setReview(null);
      setAmountText("");
      notify("Liquidity added and verified on-chain.", "success");
      setStage("Refreshing the pool…");
      await loadAll();
      await onChanged?.(poolId);
    } catch (err) {
      setFailure(failureView(err));
      notify("Adding liquidity did not finish. See details below.", "error");
      setReview(null); // a retry rebuilds from fresh data and a fresh blockhash
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // Errors from submitAndVerifyAdd are already worded (preformatted); anything else is classified here.
  function failureView(err) {
    const source = err?.cause || err;
    const diag = toFailure(source).diag;
    const signature = err?.signature || err?.details?.signature || source?.details?.signature || null;
    if (err?.details?.preformatted) return { info: { title: "", body: err.message, kind: err.kind }, diag, signature };
    const info = classifyAddError(err);
    return { info: { title: info.title, body: info.body, kind: info.kind }, diag, signature };
  }

  // ---- recheck an earlier attempt ----
  async function handleRecheck() {
    if (!attempt || rechecking) return;
    setRechecking(true);
    try {
      const settled = await resolveAddAttempt(connection, attempt, {
        readLpRaw: () => readTokenBalanceRaw(connection, publicKey, attempt.lpMint),
      });
      updateAddAttempt(wallet, attempt.poolId, { status: settled.status, ...(settled.received ? { received: String(settled.received) } : {}) });
      notify(settled.message, settled.status === "verified" ? "success" : "info");
      if (settled.status === "verified") {
        await loadAll();
        await onChanged?.(attempt.poolId);
      }
    } catch (err) {
      notify(`Couldn't check yet: ${err?.message || err}. Your transaction signature is kept.`, "error");
    } finally {
      setRechecking(false);
    }
  }

  function selectAddress() {
    const value = addressText.trim();
    if (!value) return;
    setPoolId(value);
  }

  const plan = review?.plan;
  const reviewStale = review && Date.now() - review.builtAt > PLAN_MAX_AGE_MS;
  const blockedMessage = estimate?.check && !estimate.check.ok ? estimate.check.problems[0].message : "";
  const canReview = Boolean(estimate?.pair) && !blockedMessage && !unresolved && !crossBlock && !busy && !stateLoading && !balancesLoading && Boolean(balances);

  const shareNow = state && balances && state.lpSupply > 0n ? (Number(balances.lp) / Number(state.lpSupply)) * 100 : 0;
  const estShare = state && balances && estimate?.pair ? shareAfter(balances.lp, estimate.pair.lpRaw, state.lpSupply) : 0;
  const pairLabel = sides ? `${sideLabel(sides.A)} / ${sideLabel(sides.B)}` : "";

  return (
    <div className="pool-panel">
      <div className="pool-head">
        <div>
          <strong>Add liquidity{pairLabel ? ` · ${pairLabel}` : ""}</strong>
          <small className="helper">Raydium CPMM pool</small>
        </div>
        <div className="badges">
          <span className="badge">{clusterLabel()}</span>
        </div>
        <button type="button" className="text-button" onClick={onBack} disabled={busy}>
          ← Back
        </button>
      </div>

      {/* ---- pool selection ---- */}
      <div className="field">
        <label>Pool</label>
        {pools.length > 0 && (
          <div className="liquidity-percentages" role="group" aria-label="Pool source">
            <button type="button" className={source === "mine" ? "liquidity-percentage selected" : "liquidity-percentage"} aria-pressed={source === "mine"} disabled={busy} onClick={() => { setSource("mine"); setPoolId(pools[0].record.poolId); }}>
              My pools
            </button>
            <button type="button" className={source === "address" ? "liquidity-percentage selected" : "liquidity-percentage"} aria-pressed={source === "address"} disabled={busy} onClick={() => setSource("address")}>
              By address
            </button>
          </div>
        )}
        {source === "mine" && pools.length > 0 ? (
          <select value={poolId} disabled={busy} onChange={(e) => setPoolId(e.target.value)} aria-label="Select a pool">
            {pools.map(({ record: r }) => (
              <option key={r.poolId} value={r.poolId}>
                {(r.symbol ? `$${r.symbol}` : shorten(r.mint, 4, 4)) + " / SOL · " + shorten(r.poolId, 4, 4)}
              </option>
            ))}
          </select>
        ) : (
          <div className="amount-input">
            <input
              placeholder="Raydium CPMM pool address"
              value={addressText}
              disabled={busy}
              onChange={(e) => setAddressText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && selectAddress()}
              aria-label="Pool address"
            />
            <button type="button" className="text-button" disabled={busy || !addressText.trim()} onClick={selectAddress}>
              Load
            </button>
          </div>
        )}
        <small className="helper">
          Only Raydium CPMM pools on {clusterLabel()} can be used. The address is checked against the CPMM program on-chain.
        </small>
      </div>

      {stateLoading && !state && (
        <div className="skeleton-list" aria-busy="true">
          <div className="skeleton" />
        </div>
      )}

      {stateError && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>This pool can't be used</strong>
            <p>{stateError}</p>
            <button type="button" className="text-button" onClick={loadAll} disabled={stateLoading}>
              Try again
            </button>
          </div>
        </div>
      )}

      {state && sides && (
        <>
          <dl className="pool-grid">
            <div>
              <dt>Pair</dt>
              <dd>{pairLabel}</dd>
            </div>
            <div>
              <dt>Pool reserves</dt>
              <dd>
                {fmt(rawToText(state.reserveA, sides.A.decimals))} {sideLabel(sides.A)}
                <br />
                {fmt(rawToText(state.reserveB, sides.B.decimals))} {sideLabel(sides.B)}
              </dd>
            </div>
            <div>
              <dt>Your LP position</dt>
              <dd>
                {balances ? rawToText(balances.lp, state.poolInfo.lpMint.decimals) : "—"}
                <br />
                <small>{balances ? `${fmt(shareNow, 4)}% of the pool` : ""}</small>
              </dd>
            </div>
          </dl>

          <div className="copy-row">
            <span>Pool</span>
            <code title={poolId}>{shorten(poolId, 8, 8)}</code>
            <a href={explorerAddress(poolId)} target="_blank" rel="noopener noreferrer">
              ↗
            </a>
          </div>

          {/* ---- balances ---- */}
          <div className="cost-box" aria-live="polite">
            <div className="pool-head">
              <strong>Your wallet balances</strong>
              <button type="button" className="text-button" onClick={loadAll} disabled={busy || balancesLoading || stateLoading}>
                {balancesLoading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
            {balancesError ? (
              <p className="helper">{balancesError} The amounts below can't be validated until this loads.</p>
            ) : (
              <dl className="cost-list">
                {[sides.A, sides.B].map((side) => (
                  <div key={side.mint} style={{ display: "contents" }}>
                    <dt>{sideLabel(side)}</dt>
                    <dd>{balancesLoading && !balances ? "Loading…" : balances ? rawToText(balanceOf(side) ?? 0n, decimalsOf(side)) : "—"}</dd>
                  </div>
                ))}
                {balances && !sides.A.isSol && !sides.B.isSol && (
                  <>
                    <dt>SOL (fees)</dt>
                    <dd>{rawToText(balances.sol, 9)}</dd>
                  </>
                )}
              </dl>
            )}
          </div>

          {/* ---- attempt recovery ---- */}
          {attempt && attempt.status !== "verified" && (
            <div className={`notice ${attempt.status === "failed" || attempt.status === "expired" ? "" : "notice-error"}`} role="status">
              <div>
                <strong>Earlier add: {STATUS_COPY[attempt.status]?.badge || attempt.status}</strong>
                {isUnresolvedAdd(attempt) ? (
                  <p>
                    A transaction from your wallet may have landed. Adding again is blocked until it's rechecked so liquidity isn't added twice.
                  </p>
                ) : (
                  <p>That transaction did not add liquidity. It's safe to try again.</p>
                )}
                <p>
                  <a href={explorerTx(attempt.signature)} target="_blank" rel="noopener noreferrer">
                    View transaction ↗
                  </a>{" "}
                  · <code title={attempt.signature}>{shorten(attempt.signature, 6, 6)}</code>
                </p>
                <div className="button-row">
                  {isUnresolvedAdd(attempt) && (
                    <button type="button" className="secondary-button compact" disabled={rechecking} onClick={handleRecheck}>
                      {rechecking ? "Checking…" : "Recheck on-chain"}
                    </button>
                  )}
                  {!isUnresolvedAdd(attempt) && (
                    <button type="button" className="text-button" onClick={() => removeAddAttempt(wallet, attempt.poolId)}>
                      Dismiss
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {crossBlock && (
            <div className="notice notice-error" role="status">
              <div>
                <strong>Another liquidity transaction is unresolved</strong>
                <p>{crossBlock}</p>
              </div>
            </div>
          )}

          {done && (
            <div className="success-banner">
              <span>✓</span>
              <div>
                <strong>Liquidity added and verified</strong>
                <p>
                  {fmt(rawToText(done.plan.baseIn ? done.plan.inputRaw : done.plan.otherRaw, sides.A.decimals))} {done.symbolA} +{" "}
                  {fmt(rawToText(done.plan.baseIn ? done.plan.otherRaw : done.plan.inputRaw, sides.B.decimals))} {done.symbolB} (planned amounts)
                </p>
                <p>
                  LP tokens received (your LP balance change): <strong>{rawToText(done.received, state.poolInfo.lpMint.decimals)}</strong>
                </p>
                <p>
                  <a href={explorerTx(done.signature)} target="_blank" rel="noopener noreferrer">
                    View transaction ↗
                  </a>
                </p>
              </div>
            </div>
          )}

          {failure && (
            <div className="notice notice-error" role="alert">
              <div>
                {failure.info.title && <strong>{failure.info.title}</strong>}
                <p>{failure.info.body}</p>
                {failure.signature && (
                  <p>
                    <a href={explorerTx(failure.signature)} target="_blank" rel="noopener noreferrer">
                      View transaction ↗
                    </a>
                  </p>
                )}
                {failure.diag?.stage === "signing" && (
                  <>
                    <p>
                      This is a wallet-signing failure, not an on-chain failure. Check that Phantom is unlocked and set to {clusterLabel()}
                      {CLUSTER === "devnet" ? " (Settings → Developer Settings → Testnet Mode)" : ""}, then review again.
                    </p>
                    {failure.diag?.walletErrorCode === -32603 && method === "sign" && (
                      <button type="button" className="text-button" disabled={busy} onClick={() => setMethod("signAndSend")}>
                        Use Phantom's sign-and-send on my next attempt
                      </button>
                    )}
                  </>
                )}
                <Diagnostics data={failure.diag} />
              </div>
            </div>
          )}

          {/* ---- amount entry ---- */}
          {review ? null : (
            <>
              <div className="field">
                <label htmlFor="add-liq-amount">{typed ? `${sideLabel(typed)} amount` : "Amount"}</label>
                <div className="amount-input">
                  <input
                    id="add-liq-amount"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={amountText}
                    disabled={busy}
                    onChange={(e) => setAmountText(e.target.value)}
                    aria-invalid={estimate?.parsed && !estimate.parsed.ok && estimate.parsed.kind !== "empty" ? "true" : undefined}
                  />
                  <button type="button" className="text-button" disabled={busy || !balances} onClick={chooseMax}>
                    Max
                  </button>
                  <span>{typed ? sideLabel(typed) : ""}</span>
                </div>
                <button type="button" className="text-button" disabled={busy} onClick={() => { setTypedSide((v) => (v === "A" ? "B" : "A")); setAmountText(""); }}>
                  Enter {other ? sideLabel(other) : "the other token"} instead
                </button>
                {estimate?.parsed && !estimate.parsed.ok && estimate.parsed.error && <small className="helper" role="alert">{estimate.parsed.error}</small>}
                {estimate?.pairError && <small className="helper" role="alert">{estimate.pairError}</small>}
              </div>

              <div className="field">
                <label>Slippage tolerance</label>
                <div className="liquidity-percentages" role="group" aria-label="Slippage tolerance">
                  {ADD_SLIPPAGE_OPTIONS.map((value) => (
                    <button type="button" key={value} className={slippage === value ? "liquidity-percentage selected" : "liquidity-percentage"} aria-pressed={slippage === value} onClick={() => setSlippage(value)} disabled={busy}>
                      {value}%
                    </button>
                  ))}
                </div>
              </div>

              <div className="pool-preview">
                <div>
                  <span>{typed ? `${sideLabel(typed)} in` : "In"}</span>
                  <strong>{estimate?.pair ? fmt(rawToText(estimate.pair.inputRaw, typed.decimals)) : "—"}</strong>
                </div>
                <div>
                  <span>{other ? `≈ ${sideLabel(other)} in (pool ratio)` : "Other token"}</span>
                  <strong>{estimate?.pair ? fmt(rawToText(estimate.pair.otherRaw, other.decimals)) : "—"}</strong>
                </div>
                <div>
                  <span>≈ LP tokens</span>
                  <strong>{estimate?.pair ? fmt(rawToText(estimate.pair.lpRaw, state.poolInfo.lpMint.decimals)) : "—"}</strong>
                </div>
              </div>
              <small className="helper">
                The second amount comes from the pool's live ratio. If the ratio moves while your transaction is pending, up to {slippage}% more
                of either token can be taken; the LP amount is fixed. Your share after: {estimate?.pair ? `${fmt(estShare, 4)}%` : "—"} (now {fmt(shareNow, 4)}%).
              </small>

              {blockedMessage && (
                <div className="notice notice-error" role="alert">
                  <div>
                    <strong>Can't add this amount</strong>
                    <p>{blockedMessage}</p>
                  </div>
                </div>
              )}

              <button type="button" className="primary" disabled={!canReview} onClick={handleReview}>
                {busy ? stage || "Checking…" : unresolved ? "Recheck the earlier add first" : crossBlock ? "Recheck the withdrawal first" : "Review the transaction"}
                {!busy && !unresolved && !crossBlock && <span> →</span>}
              </button>
              {!balances && !balancesLoading && !balancesError && <small className="helper">Waiting for your balances…</small>}
              {typed && estimate?.parsed?.kind === "empty" && !busy && (
                <small className="helper" role="status" data-testid="add-block-reason">
                  Enter an amount to continue.
                </small>
              )}
            </>
          )}

          {/* ---- review of the REAL transaction ---- */}
          {review && plan && (
            <div className="cost-box">
              <strong>Review: exactly what the transaction does</strong>
              <dl className="cost-list">
                <dt>Deposit {sideLabel(plan.baseIn ? sides.A : sides.B)}</dt>
                <dd>{rawToText(plan.inputRaw, (plan.baseIn ? sides.A : sides.B).decimals)}</dd>
                <dt>Deposit {sideLabel(plan.baseIn ? sides.B : sides.A)} (pool ratio)</dt>
                <dd>≈ {rawToText(plan.otherRaw, (plan.baseIn ? sides.B : sides.A).decimals)}</dd>
                <dt>LP tokens minted to you</dt>
                <dd>{rawToText(plan.lpRaw, state.poolInfo.lpMint.decimals)}</dd>
                <dt>Max {sideLabel(plan.baseIn ? sides.A : sides.B)} taken ({slippage}% ceiling)</dt>
                <dd>{rawToText(plan.capInRaw, (plan.baseIn ? sides.A : sides.B).decimals)}</dd>
                <dt>Max {sideLabel(plan.baseIn ? sides.B : sides.A)} taken ({slippage}% ceiling)</dt>
                <dd>{rawToText(plan.capOtherRaw, (plan.baseIn ? sides.B : sides.A).decimals)}</dd>
                <dt>Total SOL leaving your wallet (simulated)</dt>
                <dd>{review.sim.outflow != null ? `≈ ${solText(review.sim.outflow)} SOL` : "unavailable"}</dd>
                <dt>Your share of the pool after</dt>
                <dd>≈ {fmt(shareAfter(review.balances.lp, plan.lpRaw, plan.lpSupply), 4)}%</dd>
              </dl>
              <p className="helper">
                The simulation succeeded and the deposit instruction in this transaction was decoded and matches these numbers. The SOL total
                above includes any SOL you deposit plus network fees and account rent. Nothing has been sent yet.
              </p>
              {reviewStale && <p className="helper">This preview is older than {PLAN_MAX_AGE_MS / 1000}s. Review again to get a fresh one.</p>}
              <div className="button-row">
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setReview(null)}>
                  Edit
                </button>
                <button type="button" className="primary" disabled={busy || reviewStale} onClick={handleApprove}>
                  {busy ? stage || "Working…" : "Approve in wallet"}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
