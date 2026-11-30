import Diagnostics from "../../Diagnostics";
import { explorerTx } from "../../../lib/utils";
import { lamportsToSol, sumLamports } from "../../../lib/reclaim";

const STAGE_TEXT = {
  preparing: "Preparing the transaction…",
  simulating: "Checking it with the network…",
  signing: "Waiting for your approval in your wallet…",
  "signing-alt": "Waiting for your approval in your wallet…",
  submitting: "Submitting…",
  confirming: "Waiting for confirmation…",
  verifying: "Verifying the accounts are closed…",
};

const signed = (lamports) => `${lamports < 0 ? "−" : "+"}${lamportsToSol(Math.abs(lamports))}`;

// Per-transaction progress and the final result. Success is shown only when every transaction
// confirmed AND its accounts were verified closed on-chain.
export default function ReclaimProgress({ runs, balances, finished, onRetry, onRescan }) {
  const done = runs.filter((run) => run.status === "done");
  const closedAccounts = done.flatMap((run) => run.accounts);
  const allDone = finished && runs.length > 0 && done.length === runs.length;
  const delta =
    balances && typeof balances.before === "number" && typeof balances.after === "number"
      ? balances.after - balances.before
      : null;

  return (
    <>
      <div className="section-heading">{finished ? "Result" : "Closing accounts…"}</div>

      <div className="account-list">
        {runs.map((run, index) => (
          <div className="batch-row" key={run.accounts[0]?.address ?? index}>
            <strong>
              Transaction {index + 1} of {runs.length} · {run.accounts.length} account{run.accounts.length === 1 ? "" : "s"}
            </strong>
            {run.status === "pending" && <small>Waiting</small>}
            {run.status === "running" && (
              <small>
                <span className="spinner" aria-hidden="true" /> {STAGE_TEXT[run.stage] || "Working…"}
              </small>
            )}
            {run.status === "done" && (
              <small>
                ✓ Closed and verified.{" "}
                <a href={explorerTx(run.signature)} target="_blank" rel="noopener noreferrer">
                  View transaction ↗
                </a>
              </small>
            )}
            {run.status === "failed" && run.failure && (
              <div className="notice notice-error" role="alert">
                <div>
                  <strong>{run.failure.info.title}</strong>
                  <p>{run.failure.info.outcome}</p>
                  <p>{run.failure.info.body}</p>
                  {run.signature && (
                    <p>
                      <a href={explorerTx(run.signature)} target="_blank" rel="noopener noreferrer">
                        View transaction ↗
                      </a>
                    </p>
                  )}
                  <Diagnostics data={run.failure.diag} />
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {allDone && (
        <div className="success-banner">
          <span>✓</span>
          <div>
            <strong>
              Closed {closedAccounts.length} account{closedAccounts.length === 1 ? "" : "s"} · {lamportsToSol(sumLamports(closedAccounts))} SOL
              of rent returned
            </strong>
            <p>Verified on-chain: these accounts no longer exist.</p>
          </div>
        </div>
      )}

      {finished && !allDone && done.length > 0 && (
        <div className="notice">
          <span className="notice-icon">ⓘ</span>
          <div>
            <strong>
              Partly done: {done.length} of {runs.length} transactions completed
            </strong>
            <p>The accounts in the failed or unsent transactions are still open. Nothing was retried automatically.</p>
          </div>
        </div>
      )}

      {finished && delta !== null && (
        <dl className="cost-list">
          <dt>Wallet SOL before</dt>
          <dd>{lamportsToSol(balances.before)}</dd>
          <dt>Wallet SOL after</dt>
          <dd>{lamportsToSol(balances.after)}</dd>
          <dt className="total">Change (includes network fees)</dt>
          <dd className="total">{signed(delta)} SOL</dd>
        </dl>
      )}

      {finished && (
        <div className="guided-actions">
          {!allDone && (
            <button type="button" className="secondary-button" onClick={onRetry}>
              Retry the remaining accounts
            </button>
          )}
          <button type="button" className="primary" onClick={onRescan}>
            Scan again
          </button>
        </div>
      )}
    </>
  );
}
