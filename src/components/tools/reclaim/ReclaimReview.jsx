import { useState } from "react";
import { SERVICE_FEE_SOL } from "../../../tools/registry";
import { explorerAddress, loadLocalTokens, shorten } from "../../../lib/utils";
import { lamportsToSol, planBatches, sumLamports } from "../../../lib/reclaim";

// Last step before the wallet opens: the exact accounts, every cost shown separately, and an
// explicit confirmation. Nothing is sent from this screen until the box is ticked and the
// button is pressed.
export default function ReclaimReview({ accounts, review, onBack, onRetryEstimate, onConfirm }) {
  const [understood, setUnderstood] = useState(false);
  const known = loadLocalTokens();

  const rent = sumLamports(accounts);
  const transactions = planBatches(accounts).length;
  const feeKnown = review && !review.loading && review.feeLamports !== null;
  const net = feeKnown ? rent - review.feeLamports : null;

  return (
    <>
      <div className="section-heading">Review before you sign</div>

      <dl className="cost-list">
        <dt>Accounts to close</dt>
        <dd>{accounts.length}</dd>
        <dt>Est. rent returned to your wallet</dt>
        <dd>{lamportsToSol(rent)} SOL</dd>
        <dt>BALNEX service fee</dt>
        <dd>{SERVICE_FEE_SOL} SOL</dd>
        <dt>Est. network fee</dt>
        <dd>{review?.loading ? "Checking…" : feeKnown ? `${lamportsToSol(review.feeLamports)} SOL` : "Unavailable"}</dd>
        <dt>Wallet approvals needed</dt>
        <dd>{transactions}</dd>
        <dt className="total">Est. net change</dt>
        <dd className="total">{net === null ? "Unavailable" : `+${lamportsToSol(net)} SOL`}</dd>
      </dl>
      <small className="helper">Rent and fees are estimates until the transactions confirm.</small>

      {review?.feeError && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Couldn't estimate the network fee</strong>
            <p>{review.feeError}</p>
            <button type="button" className="text-button" onClick={onRetryEstimate}>
              Try again
            </button>
          </div>
        </div>
      )}

      <div className="section-heading">Exact accounts</div>
      <ul className="tool-list">
        {accounts.map((account) => {
          const token = account.mint ? known[account.mint] : null;
          return (
            <li key={account.address}>
              {token?.symbol ? `${token.name || token.symbol} ($${token.symbol}) · ` : ""}
              <a href={explorerAddress(account.address)} target="_blank" rel="noopener noreferrer">
                {shorten(account.address, 8, 8)} ↗
              </a>{" "}
              · {lamportsToSol(account.lamports)} SOL
            </li>
          );
        })}
      </ul>

      <div className="notice">
        <span className="notice-icon">ⓘ</span>
        <div>
          <strong>What this does</strong>
          <p>
            It closes these empty token accounts and sends each account's rent deposit back to your wallet. No tokens are
            lost, because the accounts are empty. An account can be created again automatically if you receive that token
            later.
          </p>
        </div>
      </div>

      <label className="check-row">
        <input type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} />
        <span>I've reviewed these accounts and want to close them.</span>
      </label>

      <div className="guided-actions">
        <button type="button" className="secondary-button" onClick={onBack}>
          ← Back
        </button>
        <button type="button" className="primary" disabled={!understood || !feeKnown} onClick={onConfirm}>
          Close {accounts.length} account{accounts.length === 1 ? "" : "s"}
        </button>
      </div>
      <small className="helper">
        Your wallet will ask you to approve {transactions === 1 ? "the transaction" : `${transactions} transactions, one at a time`}.
        Nothing is sent without your approval.
      </small>
    </>
  );
}
