import { PublicKey } from "@solana/web3.js";
import { useCallback, useEffect, useState } from "react";
import { addLiquidityProblem, maxSolWithSlippage, rawForPercent, requiredSolForToken, shareAfterDeposit } from "../lib/liquidityMath";
import { prepareAddLiquidity } from "../lib/raydium";
import { StageError, inspectTransaction, signSendConfirm, simulateWithCost, toFailure } from "../lib/txRunner";
import { explorerTx, fromRawUnits, shorten, toRawUnits } from "../lib/utils";
import Diagnostics from "./Diagnostics";
import TxSteps from "./TxSteps";

const SLIPPAGE_OPTIONS = [0.5, 1, 3];
const PERCENTS = [25, 50, 75, 90];
const fmt = (n, max = 6) => Number(n).toLocaleString(undefined, { maximumFractionDigits: max });

// Add liquidity to ONE verified pool at its current ratio. Nothing is built, simulated or sent
// until the user presses the confirm button; wallet balances are read-only lookups.
export default function AddLiquidity({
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
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState(1);
  const [balances, setBalances] = useState({ loading: true, token: 0n, sol: 0, error: "" });
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [failure, setFailure] = useState(null);
  const [done, setDone] = useState(null);
  // Chosen by the user after a failure; never switched automatically.
  const [method, setMethod] = useState("sign");

  const poolInfo = verified.poolInfo;
  const tokenSide = poolInfo.mintA.address === record.mint ? poolInfo.mintA : poolInfo.mintB;
  const decimals = tokenSide.decimals;
  const symbol = verified.tokenSymbol || record.symbol || "tokens";

  const loadBalances = useCallback(async () => {
    setBalances((b) => ({ ...b, loading: true, error: "" }));
    try {
      const [accounts, lamports] = await Promise.all([
        connection.getParsedTokenAccountsByOwner(publicKey, { mint: new PublicKey(record.mint) }),
        connection.getBalance(publicKey, "confirmed"),
      ]);
      const token = accounts.value.reduce((t, { account: a }) => t + BigInt(a.data.parsed.info.tokenAmount.amount), 0n);
      setBalances({ loading: false, token, sol: lamports / 1e9, error: "" });
    } catch (err) {
      setBalances({ loading: false, token: 0n, sol: 0, error: err?.message || String(err) });
    }
  }, [connection, publicKey, record.mint]);

  useEffect(() => {
    loadBalances();
  }, [loadBalances]);

  let tokenRaw = 0n;
  let amountError = "";
  if (amount.trim()) {
    try {
      tokenRaw = toRawUnits(amount, decimals);
    } catch (err) {
      amountError = err.message;
    }
  }
  const tokenUi = tokenRaw > 0n ? Number(fromRawUnits(tokenRaw, decimals)) : 0;
  const needSol = requiredSolForToken(verified.reserves, tokenUi);
  const maxSol = maxSolWithSlippage(needSol, slippage);
  const share = shareAfterDeposit(verified.reserves, tokenUi);
  const problem = amountError || (tokenRaw > 0n && !balances.loading && !balances.error ? addLiquidityProblem({ tokenRaw, tokenBalanceRaw: balances.token, maxSol, solBalance: balances.sol }) : "");
  const canSubmit = tokenRaw > 0n && !problem && !balances.loading && !balances.error && !busy;

  async function handleAdd() {
    if (!canSubmit) return;
    setFailure(null);
    setDone(null);
    setBusy(true);
    try {
      setStage("Building the deposit…");
      const raydium = await getRaydium();
      const built = await prepareAddLiquidity(raydium, {
        poolInfo,
        poolKeys: verified.poolKeys,
        amountRaw: tokenRaw,
        // true when the token we're providing is the pool's "A" side
        baseIn: poolInfo.mintA.address === record.mint,
        slippagePercent: slippage,
      });
      const tx = built.transaction;
      if (!tx) throw new Error("The Raydium SDK didn't return a transaction to sign.");

      setStage("Inspecting the transaction…");
      const inspection = await inspectTransaction(connection, tx, publicKey, poolInfo?.programId);
      // Public data only (addresses, sizes, amounts); never keys.
      const diagnostics = {
        pool: record.poolId,
        cpmmProgram: poolInfo?.programId || null,
        tokenMint: record.mint,
        tokenInputRaw: String(tokenRaw),
        estimatedSolIn: needSol,
        maxSolIn: maxSol,
        slippagePercent: slippage,
        tokenBalanceRaw: String(balances.token),
        solBalance: balances.sol,
        method,
      };
      if (inspection.problems.length) {
        throw new StageError("prepare", `Transaction check failed: ${inspection.problems.join(" ")}`, { submitted: false, inspection, extra: diagnostics });
      }

      setStage("Simulating…");
      try {
        await simulateWithCost(connection, tx, publicKey);
      } catch (simErr) {
        if (simErr instanceof StageError) simErr.details = { ...simErr.details, inspection, extra: diagnostics };
        throw simErr;
      }

      const labels = {
        signing: "Waiting for Phantom approval…",
        submitting: "Sending…",
        confirming: "Waiting for confirmation…",
      };
      const { signature } = await signSendConfirm({
        connection,
        transaction: tx,
        signTransaction,
        sendTransaction,
        onStage: (name) => setStage(labels[name] || ""),
        method,
        context: { inspection, transactionFormat: inspection.version, extra: diagnostics },
      });

      setDone({ signature, token: tokenUi });
      setAmount("");
      notify("Liquidity added and confirmed.", "success");
      setStage("Refreshing your position…");
      await onChanged(signature);
      await loadBalances();
    } catch (err) {
      setFailure(toFailure(err));
      notify("Adding liquidity did not complete. See details below.", "error");
    } finally {
      setBusy(false);
      setStage("");
    }
  }

  return (
    <div className="pool-panel">
      <div className="pool-head">
        <strong>Add liquidity · {record.symbol ? `$${record.symbol}` : shorten(record.mint, 4, 4)} / SOL</strong>
        <button type="button" className="text-button" onClick={onBack} disabled={busy}>
          ← Pool details
        </button>
      </div>

      <dl className="pool-grid">
        <div>
          <dt>Pool reserves</dt>
          <dd>
            {fmt(verified.reserves.token)} {symbol}
            <br />
            {fmt(verified.reserves.sol)} SOL
          </dd>
        </div>
        <div>
          <dt>Your wallet</dt>
          <dd>
            {balances.loading ? "Loading…" : balances.error ? "Unavailable" : `${fromRawUnits(balances.token, decimals)} ${symbol}`}
            <br />
            {balances.loading || balances.error ? "" : `${fmt(balances.sol, 4)} SOL`}
          </dd>
        </div>
      </dl>
      {balances.error && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Couldn't read your balances</strong>
            <p>{balances.error}</p>
            <button type="button" className="text-button" onClick={loadBalances}>
              Retry
            </button>
          </div>
        </div>
      )}

      {done && (
        <div className="success-banner">
          <span>✓</span>
          <div>
            <strong>Liquidity added ({fmt(done.token)} {symbol} + SOL)</strong>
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
            <strong>{failure.info.title}</strong>
            <p>{failure.info.outcome}</p>
            <p>{failure.info.body}</p>
            {failure.diag?.walletErrorCode === -32603 && method === "sign" && (
              <button type="button" className="text-button" disabled={busy} onClick={() => setMethod("signAndSend")}>
                Use Phantom's sign-and-send on my next attempt
              </button>
            )}
            <Diagnostics data={failure.diag} />
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="add-token-amount">{symbol} to add</label>
        <div className="liquidity-percentages" role="group" aria-label="Share of your token balance">
          {PERCENTS.map((value) => (
            <button
              type="button"
              key={value}
              className="liquidity-percentage"
              disabled={busy || balances.loading || balances.token <= 0n}
              onClick={() => setAmount(fromRawUnits(rawForPercent(balances.token, value), decimals))}
            >
              {value}%
            </button>
          ))}
        </div>
        <input
          id="add-token-amount"
          inputMode="decimal"
          placeholder="0.0"
          value={amount}
          disabled={busy}
          onChange={(e) => setAmount(e.target.value)}
        />
        {problem && <small className="helper">{problem}</small>}
      </div>

      <div className="field">
        <label>Slippage tolerance</label>
        <div className="liquidity-percentages" role="group" aria-label="Slippage tolerance">
          {SLIPPAGE_OPTIONS.map((value) => (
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
          <span>{symbol} in</span>
          <strong>{tokenUi > 0 ? fmt(tokenUi) : "—"}</strong>
        </div>
        <div>
          <span>≈ SOL in</span>
          <strong>{needSol > 0 ? fmt(needSol) : "—"}</strong>
        </div>
        <div>
          <span>Max SOL ({slippage}% slippage)</span>
          <strong>{maxSol > 0 ? fmt(maxSol) : "—"}</strong>
        </div>
        <div>
          <span>Pool share added</span>
          <strong>{share > 0 ? `${fmt(share * 100, 4)}%` : "—"}</strong>
        </div>
      </div>
      <small className="helper">
        You deposit both sides at the pool's current ratio ({fmt(verified.reserves.sol / verified.reserves.token, 10)} SOL per{" "}
        {symbol}), so adding liquidity doesn't move the price. Raydium computes the final SOL amount on-chain; the slippage
        limit is the most you will pay if the ratio shifts before confirmation. Network fees and any account rent are paid
        in addition. You receive LP tokens for your share. Nothing is sent until you confirm in your wallet.
      </small>

      {busy && <TxSteps stage={stage} />}
      <button type="button" className="primary" disabled={!canSubmit} onClick={handleAdd}>
        {busy ? stage || "Working…" : tokenUi > 0 ? "Confirm: add liquidity" : "Enter an amount"}
      </button>
    </div>
  );
}
