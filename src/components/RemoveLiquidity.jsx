import { useCallback, useEffect, useRef, useState } from "react";
import { CLUSTER, WSOL_MINT } from "../config";
import { poolSides, sideLabel } from "../lib/addLiquidity";
import { LIQUIDITY_ATTEMPT_EVENTS, otherFlowBlock } from "../lib/liquidityGuard";
import { assertExpectedNetwork, clusterLabel } from "../lib/network";
import { fetchPoolBalances } from "../lib/poolBalances";
import { applyComputeBudget, loadPoolState, prepareRemoveLiquidity, readLpAccounts } from "../lib/raydium";
import { MARGIN_PERCENT, MAX_NETWORK_FEE_LAMPORTS, PRIORITY_MICROLAMPORTS, limitFromSimulation } from "../lib/computeBudget";
import {
  REMOVE_SLIPPAGE_OPTIONS,
  burnForPercent,
  classifyRemoveError,
  computeWithdraw,
  getRemoveAttemptToShow,
  isUnresolvedRemove,
  rawText,
  removeRemoveAttempt,
  removeSlippageBps,
  resolveRemoveAttempt,
  submitAndVerifyRemove,
  updateRemoveAttempt,
} from "../lib/removeLiquidity";
import { StageError, describeFee, inspectTransaction, messageOf, signSendConfirm, simulateWithCost, toFailure } from "../lib/txRunner";
import { explorerTx, shorten } from "../lib/utils";
import Diagnostics from "./Diagnostics";

const PLAN_MAX_AGE_MS = 40000;
const ATA_RENT_LAMPORTS = 2039280n; // rent-exempt minimum of a token account
const fmt = (n, max = 6) => Number(n).toLocaleString(undefined, { maximumFractionDigits: max });
const solText = (lamports) => {
  const value = BigInt(Math.round(Number(lamports)));
  return (value < 0n ? "−" : "") + rawText(value < 0n ? -value : value, 9);
};

const STATUS_BADGE = {
  submitted: "Submitted, not confirmed",
  confirmed: "Confirmed, not verified yet",
  verified: "Verified",
  failed: "Failed on-chain",
  expired: "Expired, nothing withdrawn",
};

// Withdraw liquidity from ONE verified pool. The pool address comes from the verified record, never
// from user input. Everything used to build the transaction (token accounts, pool reserves, LP balance)
// is re-read from the chain at review time; the page-load data is only a first display.
export default function RemoveLiquidity({
  record,
  verified,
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
  const poolId = record.poolId;

  const [percent, setPercent] = useState("");
  const [slippage, setSlippage] = useState(1);
  const [method, setMethod] = useState("sign"); // chosen by the user after a failure, never automatic

  const [live, setLive] = useState(null); // { state, lpView, sides } read fresh from the chain
  const [liveError, setLiveError] = useState("");
  const [liveLoading, setLiveLoading] = useState(false);
  const [review, setReview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [failure, setFailure] = useState(null);
  const [done, setDone] = useState(null);
  const [attempt, setAttempt] = useState(null);
  const [rechecking, setRechecking] = useState(false);
  const busyRef = useRef(false); // synchronous duplicate-submission guard
  const loadRun = useRef(0);
  const getRaydiumRef = useRef(getRaydium);
  getRaydiumRef.current = getRaydium;

  const [crossBlock, setCrossBlock] = useState("");
  const syncAttempt = useCallback(() => {
    setAttempt(getRemoveAttemptToShow(wallet, poolId));
    setCrossBlock(otherFlowBlock("withdrawal", wallet, poolId));
  }, [wallet, poolId]);
  useEffect(() => {
    syncAttempt();
    for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.addEventListener(name, syncAttempt);
    return () => {
      for (const name of LIQUIDITY_ATTEMPT_EVENTS) window.removeEventListener(name, syncAttempt);
    };
  }, [syncAttempt]);

  // Fresh pool state + LP accounts (the withdrawable amount is the ASSOCIATED account's balance only).
  const loadLive = useCallback(async () => {
    const run = ++loadRun.current;
    setLiveLoading(true);
    setLiveError("");
    try {
      const raydium = await getRaydiumRef.current();
      const state = await loadPoolState(raydium, connection, poolId);
      const lpView = await readLpAccounts(connection, publicKey, state.poolInfo.lpMint.address);
      let balances = null;
      try {
        balances = await fetchPoolBalances(connection, publicKey, {
          mints: [state.poolInfo.mintA.address, state.poolInfo.mintB.address].filter((m) => m !== WSOL_MINT),
          lpMint: state.poolInfo.lpMint.address,
        });
      } catch {
        // Balances are informational here; the withdrawal itself re-reads what it needs.
      }
      if (loadRun.current === run) setLive({ state, lpView, sides: poolSides(state.poolInfo, WSOL_MINT), balances });
    } catch (err) {
      if (loadRun.current === run) {
        setLive(null);
        setLiveError(err instanceof StageError ? err.message : `Couldn't read this pool or your LP accounts: ${err?.message || err}`);
      }
    } finally {
      if (loadRun.current === run) setLiveLoading(false);
    }
  }, [connection, publicKey, poolId]);

  useEffect(() => {
    loadLive();
    return () => {
      loadRun.current += 1;
    };
  }, [loadLive]);

  const lpDecimals = live?.state.poolInfo.lpMint.decimals ?? verified.lpDecimals;
  const withdrawable = live ? live.lpView.withdrawableRaw : null;
  const otherLp = live ? live.lpView.otherRaw : 0n;
  const unresolved = isUnresolvedRemove(attempt);
  const sides = live?.sides;
  const labelA = sides ? sideLabel(sides.A) : "token";
  const labelB = sides ? sideLabel(sides.B) : "SOL";
  const bps = removeSlippageBps(slippage);

  // Live estimate while choosing (exact BigInt from the freshly read reserves).
  const burn = live && percent ? burnForPercent(withdrawable, percent) : 0n;
  const estimate = live && burn > 0n
    ? computeWithdraw({ baseReserve: live.state.reserveA, quoteReserve: live.state.reserveB, lpSupply: live.state.lpSupply, burnRaw: burn, bps })
    : null;

  const failureView = (err) => {
    const source = err?.cause || err;
    const diag = toFailure(source).diag;
    const signature = err?.signature || err?.details?.signature || source?.details?.signature || null;
    if (err?.details?.preformatted) return { info: { title: "", body: err.message, kind: err.kind }, diag, signature };
    const info = classifyRemoveError(err);
    return { info: { title: info.title, body: info.body, kind: info.kind }, diag, signature };
  };

  // ---- review: fresh state, real transaction, checks, simulation ----
  async function handleReview() {
    if (busyRef.current || !percent) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    setDone(null);
    setReview(null);
    try {
      if (unresolved) {
        throw new StageError("prepare", "An earlier withdrawal from this pool is still unresolved. Recheck it before withdrawing again.", { submitted: false });
      }
      const blockedByDeposit = otherFlowBlock("withdrawal", wallet, poolId);
      if (blockedByDeposit) throw new StageError("prepare", blockedByDeposit, { submitted: false });
      await assertExpectedNetwork(connection);
      setStage("Reading the pool and your LP account…");
      const raydium = await getRaydiumRef.current();
      setStage("Building the withdrawal…");
      const prepared = await prepareRemoveLiquidity(raydium, { poolId, owner: publicKey, percent, slippagePercent: slippage });
      const { plan, lpView } = prepared;
      const tx = prepared.built.transaction;

      setStage("Inspecting the transaction…");
      let inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
      const diagnostics = {
        pool: poolId,
        cpmmProgram: prepared.programId,
        lpMint: prepared.state.poolInfo.lpMint.address,
        lpAccount: lpView.ata,
        lpWithdrawableRaw: String(lpView.withdrawableRaw),
        lpOtherAccountsRaw: String(lpView.otherRaw),
        lpToBurnRaw: String(plan.burnRaw),
        selectedPercent: percent,
        slippagePercent: slippage,
        estARaw: String(plan.estARaw),
        estBRaw: String(plan.estBRaw),
        minARaw: String(plan.minARaw),
        minBRaw: String(plan.minBRaw),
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
      // BALNEX-owned compute budget (Devnet legacy only), built BEFORE the review: SetComputeUnitPrice(0) then SetComputeUnitLimit
      // (simulated units + margin). The transaction is then inspected and simulated again exactly as it will be signed, so the
      // user reviews the complete transaction. With a price instruction present Phantom adds nothing of its own.
      let budget = null;
      if (inspection.version === "legacy" && CLUSTER === "devnet") {
        let units;
        try {
          units = limitFromSimulation(sim.unitsConsumed);
        } catch (budgetErr) {
          throw new StageError("simulation", budgetErr.message, { submitted: false, inspection, extra: diagnostics });
        }
        applyComputeBudget(tx, { units, microLamports: PRIORITY_MICROLAMPORTS });
        budget = { units, microLamports: PRIORITY_MICROLAMPORTS, simulatedUnits: sim.unitsConsumed, marginPercent: MARGIN_PERCENT };
        inspection = await inspectTransaction(connection, tx, publicKey, prepared.programId);
        if (inspection.problems.length) {
          throw new StageError("prepare", `Transaction check failed: ${inspection.problems.join(" ")}`, { submitted: false, inspection, extra: diagnostics });
        }
        try {
          sim = await simulateWithCost(connection, tx, publicKey);
        } catch (simErr) {
          if (simErr instanceof StageError) simErr.details = { ...simErr.details, inspection, extra: diagnostics };
          throw simErr;
        }
        budget.finalSimulatedUnits = sim.unitsConsumed;
        diagnostics.budget = budget;
      }
      let networkFee = null;
      try {
        const fee = await connection.getFeeForMessage(messageOf(tx), "confirmed");
        if (typeof fee?.value === "number") networkFee = fee.value;
      } catch {
        // Shown as unavailable rather than guessed.
      }
      if (budget) {
        // The fee must be known, must equal what BALNEX computes from the message itself, and must be under the absolute ceiling.
        let local = null;
        try {
          local = describeFee(tx);
        } catch {
          local = null;
        }
        if (networkFee == null || local?.total !== networkFee) {
          throw new StageError("prepare", `The fee BALNEX computed from the transaction (${local?.total ?? "unknown"}) doesn't match the network's (${networkFee ?? "unavailable"}). Nothing was sent.`, { submitted: false, feeMismatch: true, inspection, extra: diagnostics });
        }
        if (networkFee > MAX_NETWORK_FEE_LAMPORTS) {
          throw new StageError("prepare", `The network fee (${networkFee} lamports) is above BALNEX's ${MAX_NETWORK_FEE_LAMPORTS}-lamport safety ceiling. Nothing was signed or sent.`, { submitted: false, feeCapExceeded: true, inspection, extra: diagnostics });
        }
      }
      const ataCreations = inspection.instructions.filter((i) => i.program === "Associated Token").length;

      setLive((prev) => (prev ? { ...prev, state: prepared.state, lpView } : prev));
      setReview({ prepared, plan, lpView, inspection, diagnostics, sim, networkFee, budget, ataCreations, builtAt: Date.now() });
    } catch (err) {
      setFailure(failureView(err));
      notify("Couldn't prepare the withdrawal. Nothing was sent.", "error");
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
      if (Date.now() - review.builtAt > PLAN_MAX_AGE_MS) {
        setReview(null);
        throw new StageError("prepare", "The review is out of date (its blockhash may have expired). Review again; nothing was sent.", { submitted: false, staleBlockhash: true });
      }
      if (isUnresolvedRemove(getRemoveAttemptToShow(wallet, poolId))) {
        throw new StageError("prepare", "An earlier withdrawal from this pool is still unresolved. Recheck it before withdrawing again.", { submitted: false });
      }
      const blockedByDeposit = otherFlowBlock("withdrawal", wallet, poolId);
      if (blockedByDeposit) throw new StageError("prepare", blockedByDeposit, { submitted: false });
      await assertExpectedNetwork(connection);

      // LP balance right before signing: the baseline for verification, and a hard ceiling on the burn.
      let before;
      try {
        before = await readLpAccounts(connection, publicKey, review.prepared.state.poolInfo.lpMint.address);
      } catch (err) {
        throw new StageError("prepare", `Couldn't read your LP balance before signing (${err?.message || err}). Nothing was sent.`, { submitted: false, cause: err });
      }
      if (before.withdrawableRaw < review.plan.burnRaw) {
        setReview(null);
        throw new StageError("prepare", "Your LP balance dropped below the amount in this review. Review again; nothing was sent.", { submitted: false });
      }

      const labels = { a: labelA, b: labelB };
      const stageLabels = {
        signing: "Waiting for Phantom approval… approve within about 30 seconds or it expires (nothing is sent)",
        "signing-alt": "Waiting for Phantom sign-and-send…",
        submitting: "Sending…",
        confirming: "Waiting for confirmation…",
      };
      const lpMint = review.prepared.state.poolInfo.lpMint.address;
      const { signature, lpAfter } = await submitAndVerifyRemove({
        connection,
        transaction: review.prepared.built.transaction,
        signTransaction,
        sendTransaction,
        signSendConfirm: (args) =>
          signSendConfirm({
            ...args,
            context: { inspection: review.inspection, transactionFormat: review.inspection.version, extra: review.diagnostics },
            // Devnet legacy with BALNEX's own budget: the freshest blockhash goes in right before Phantom opens (reviewed fee must not
            // rise), the signed message must be byte-for-byte the reviewed one, the 10,000-lamport ceiling applies before and after
            // signing, and a blockhash that died while Phantom was open stops everything before it is sent.
            refreshBlockhash: Boolean(review.budget),
            reviewedFeeLamports: review.budget ? review.networkFee : null,
            enforceIntegrity: Boolean(review.budget),
            expectedBudget: review.budget ? { units: review.budget.units, microLamports: review.budget.microLamports } : null,
            maxFeeLamports: review.budget ? MAX_NETWORK_FEE_LAMPORTS : null,
          }),
        method,
        onStage: (name) => setStage(stageLabels[name] || ""),
        attemptFields: {
          wallet,
          poolId,
          mint: record.mint,
          lpMint,
          lpAccount: before.ata,
          plan: review.plan,
          labels,
          lpBefore: before.withdrawableRaw,
          percent,
          slippage,
        },
        blockhash: review.inspection.recentBlockhash,
        readLpRaw: async () => (await readLpAccounts(connection, publicKey, lpMint)).withdrawableRaw,
      });

      setDone({ signature, percent, lpAfter, plan: review.plan, labels });
      setReview(null);
      setPercent("");
      notify("Withdrawal verified on-chain.", "success");
      setStage("Refreshing your position…");
      await loadLive();
      await onChanged?.(signature);
    } catch (err) {
      setFailure(failureView(err));
      notify("The withdrawal did not finish. See details below.", "error");
      setReview(null); // a retry rebuilds from fresh data and a fresh blockhash
      syncAttempt();
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStage("");
    }
  }

  // ---- recheck an earlier attempt ----
  async function handleRecheck() {
    if (!attempt || rechecking) return;
    setRechecking(true);
    try {
      const settled = await resolveRemoveAttempt(connection, attempt, {
        readLpRaw: async () => (await readLpAccounts(connection, publicKey, attempt.lpMint)).withdrawableRaw,
      });
      updateRemoveAttempt(wallet, attempt.poolId, { status: settled.status, pending: Boolean(settled.pending) });
      notify(settled.message, settled.status === "verified" ? "success" : "info");
      await loadLive();
      if (settled.status === "verified") await onChanged?.(attempt.signature);
    } catch (err) {
      notify(`Couldn't check yet: ${err?.message || err}. Your transaction signature is kept.`, "error");
    } finally {
      setRechecking(false);
    }
  }

  const plan = review?.plan;
  const reviewStale = review && Date.now() - review.builtAt > PLAN_MAX_AGE_MS;
  const canReview = Boolean(percent) && live && withdrawable > 0n && !unresolved && !crossBlock && !busy && !liveLoading;
  const badge = attempt ? (attempt.status === "submitted" && attempt.pending ? "Pending, not confirmed" : STATUS_BADGE[attempt.status] || attempt.status) : "";

  return (
    <div className="pool-panel">
      <div className="pool-head">
        <strong>Remove liquidity · {sides ? `${labelA} / ${labelB}` : `${record.symbol ? `$${record.symbol}` : shorten(record.mint, 4, 4)} / SOL`}</strong>
        <div className="badges">
          <span className="badge">{clusterLabel()}</span>
        </div>
        <button type="button" className="text-button" onClick={onBack} disabled={busy}>
          ← Pool details
        </button>
      </div>

      <div className="copy-row">
        <span>Pool</span>
        <code title={poolId}>{shorten(poolId, 8, 8)}</code>
      </div>

      {liveError && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Couldn't read the pool</strong>
            <p>{liveError}</p>
            <button type="button" className="text-button" onClick={loadLive} disabled={liveLoading}>
              Try again
            </button>
          </div>
        </div>
      )}

      {live && (
        <dl className="pool-grid">
          <div>
            <dt>Withdrawable LP (associated account)</dt>
            <dd>{rawText(withdrawable, lpDecimals)}</dd>
          </div>
          <div>
            <dt>Pool reserves (live)</dt>
            <dd>
              {fmt(rawText(live.state.reserveA, sides.A.decimals))} {labelA}
              <br />
              {fmt(rawText(live.state.reserveB, sides.B.decimals))} {labelB}
            </dd>
          </div>
        </dl>
      )}
      {liveLoading && !live && (
        <div className="skeleton-list" aria-busy="true">
          <div className="skeleton" />
        </div>
      )}

      {live && otherLp > 0n && (
        <div className="notice">
          <span className="notice-icon">ⓘ</span>
          <div>
            <strong>Some LP isn't withdrawable from here</strong>
            <p>
              {rawText(otherLp, lpDecimals)} LP is held in token account(s) other than your associated LP account. BALNEX only withdraws from the
              associated account, so that amount isn't included above.
            </p>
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

      {/* ---- earlier attempt (survives a refresh) ---- */}
      {attempt && attempt.status !== "verified" && (
        <div className={`notice ${attempt.status === "failed" || attempt.status === "expired" ? "" : "notice-error"}`} role="status">
          <div>
            <strong>Earlier withdrawal: {badge}</strong>
            {isUnresolvedRemove(attempt) ? (
              <p>That transaction may still land. A new withdrawal is blocked until it's rechecked, so the same LP isn't withdrawn twice.</p>
            ) : (
              <p>That transaction did not withdraw anything. It's safe to try again.</p>
            )}
            <p>
              <a href={explorerTx(attempt.signature)} target="_blank" rel="noopener noreferrer">
                View transaction ↗
              </a>{" "}
              · <code title={attempt.signature}>{shorten(attempt.signature, 6, 6)}</code>
            </p>
            <div className="button-row">
              {isUnresolvedRemove(attempt) ? (
                <button type="button" className="secondary-button compact" disabled={rechecking} onClick={handleRecheck}>
                  {rechecking ? "Checking…" : "Recheck on-chain"}
                </button>
              ) : (
                <button type="button" className="text-button" onClick={() => removeRemoveAttempt(wallet, attempt.poolId)}>
                  Dismiss
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {done && (
        <div className="success-banner">
          <span>✓</span>
          <div>
            <strong>Withdrawal verified ({done.percent}%)</strong>
            <p>Your associated LP balance dropped by the withdrawn amount, read back from the chain.</p>
            {live?.balances && (
              <p>
                Now in your wallet: {fmt(rawText(live.balances.tokens[(sides.A.isSol ? sides.B : sides.A).mint] ?? 0n, (sides.A.isSol ? sides.B : sides.A).decimals))}{" "}
                {sides.A.isSol ? labelB : labelA} · {rawText(live.balances.sol, 9)} SOL
              </p>
            )}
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
                  This is a wallet-signing failure, not a Raydium or on-chain failure. Check that Phantom is unlocked and set to {clusterLabel()}
                  {CLUSTER === "devnet" ? " (Settings → Developer Settings → Testnet Mode)" : ""}, then review again. Every review rebuilds the
                  withdrawal from fresh on-chain data and a fresh blockhash.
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

      {live && !(withdrawable > 0n) ? (
        <div className="notice">
          <span className="notice-icon">ⓘ</span>
          <div>
            <strong>Nothing to withdraw</strong>
            <p>
              {otherLp > 0n
                ? "Your LP tokens aren't in your associated LP account, so liquidity can't be removed from here."
                : "The connected wallet holds no LP tokens for this pool. They may have been withdrawn already or sent to another wallet."}
            </p>
          </div>
        </div>
      ) : (
        live &&
        !review && (
          <>
            <div className="field">
              <label>Amount to remove</label>
              <div className="liquidity-percentages" role="group" aria-label="Share of your liquidity">
                {[25, 50, 75, 100].map((value) => (
                  <button
                    type="button"
                    key={value}
                    className={percent === String(value) ? "liquidity-percentage selected" : "liquidity-percentage"}
                    aria-pressed={percent === String(value)}
                    onClick={() => setPercent(String(value))}
                    disabled={busy}
                  >
                    {value}%
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>Slippage tolerance</label>
              <div className="liquidity-percentages" role="group" aria-label="Slippage tolerance">
                {REMOVE_SLIPPAGE_OPTIONS.map((value) => (
                  <button
                    type="button"
                    key={value}
                    className={slippage === value ? "liquidity-percentage selected" : "liquidity-percentage"}
                    aria-pressed={slippage === value}
                    onClick={() => setSlippage(value)}
                    disabled={busy}
                  >
                    {value}%
                  </button>
                ))}
              </div>
            </div>

            <div className="pool-preview">
              <div>
                <span>LP to burn</span>
                <strong>{estimate?.ok ? rawText(estimate.burnRaw, lpDecimals) : "—"}</strong>
              </div>
              <div>
                <span>≈ {labelA} back</span>
                <strong>{estimate?.ok ? fmt(rawText(estimate.estARaw, sides.A.decimals)) : "—"}</strong>
              </div>
              <div>
                <span>≈ {labelB} back</span>
                <strong>{estimate?.ok ? fmt(rawText(estimate.estBRaw, sides.B.decimals)) : "—"}</strong>
              </div>
            </div>
            <small className="helper">
              Estimates use your share of the pool's live reserves. The transaction guarantees at least {100 - slippage}% of them. Wrapped SOL from the
              pool is returned to you as SOL.
            </small>

            <button type="button" className="danger-button" disabled={!canReview} onClick={handleReview}>
              <span aria-hidden="true">⊖</span>{" "}
              {busy ? stage || "Checking…" : unresolved ? "Recheck the earlier withdrawal first" : crossBlock ? "Recheck the deposit first" : percent ? `Review: remove ${percent}%` : "Choose an amount"}
            </button>
          </>
        )
      )}

      {/* ---- review of the REAL transaction ---- */}
      {review && plan && sides && (
        <div className="cost-box">
          <strong>Review: exactly what the transaction does</strong>
          <dl className="cost-list">
            <dt>Pool</dt>
            <dd>
              {labelA} / {labelB}
            </dd>
            <dt>Withdrawal</dt>
            <dd>{plan.percent}% of your withdrawable LP</dd>
            <dt>LP tokens burned</dt>
            <dd>{rawText(plan.burnRaw, lpDecimals)}</dd>
            <dt>Estimated {labelA} back</dt>
            <dd>≈ {rawText(plan.estARaw, sides.A.decimals)}</dd>
            <dt>Estimated {labelB} back</dt>
            <dd>≈ {rawText(plan.estBRaw, sides.B.decimals)}</dd>
            <dt>Guaranteed minimum {labelA} ({slippage}% slippage)</dt>
            <dd>{rawText(plan.minARaw, sides.A.decimals)}</dd>
            <dt>Guaranteed minimum {labelB} ({slippage}% slippage)</dt>
            <dd>{rawText(plan.minBRaw, sides.B.decimals)}</dd>
            <dt>Network fee</dt>
            <dd>{review.networkFee != null ? `${solText(review.networkFee)} SOL` : "unavailable"}</dd>
            <dt>New token accounts (rent)</dt>
            <dd>
              {review.ataCreations > 0
                ? `${review.ataCreations} × ≈ ${solText(ATA_RENT_LAMPORTS)} SOL (kept by the account, not a fee)`
                : "none needed"}
            </dd>
            <dt>Simulated net SOL change for your wallet</dt>
            <dd>{review.sim.outflow != null ? `${solText(-review.sim.outflow)} SOL (includes SOL returned, fees and rent)` : "unavailable"}</dd>
          </dl>
          <p className="helper">
            The withdraw instruction in this transaction was decoded and its LP amount and minimums match these numbers; the simulation succeeded.
            Nothing has been sent yet.
          </p>
          {reviewStale && <p className="helper">This review is older than {PLAN_MAX_AGE_MS / 1000}s. Review again to get a fresh one.</p>}
          <div className="button-row">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setReview(null)}>
              Edit
            </button>
            <button type="button" className="danger-button" disabled={busy || reviewStale} onClick={handleApprove}>
              {busy ? stage || "Working…" : "Approve in wallet"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
