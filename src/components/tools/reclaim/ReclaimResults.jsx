import { explorerAddress, loadLocalTokens, shorten } from "../../../lib/utils";
import { lamportsToSol, sumLamports } from "../../../lib/reclaim";

function tokenLabel(mint, known) {
  const token = mint ? known[mint] : null;
  if (token?.symbol) return `${token.name || token.symbol} ($${token.symbol})`;
  return mint ? `Token ${shorten(mint, 6, 6)}` : "Unknown token";
}

// Read-only scan results. Eligible accounts can be selected; ineligible ones are listed with
// the exact reason so nothing is hidden or assumed safe.
export default function ReclaimResults({ scan, selected, selectedAccounts, onToggle, onSelectAll, onSelectNone, onReview, onRescan }) {
  const { eligible, ineligible, totalLamports } = scan.summary;
  const known = loadLocalTokens();
  const scanned = eligible.length + ineligible.length;

  return (
    <>
      {scan.warnings.map((warning) => (
        <div className="notice notice-error" key={warning} role="alert">
          <div>
            <strong>Partial scan</strong>
            <p>{warning}</p>
          </div>
        </div>
      ))}

      <div className="pool-preview">
        <div>
          <span>Token accounts</span>
          <strong>{scanned}</strong>
        </div>
        <div>
          <span>Can be closed</span>
          <strong>{eligible.length}</strong>
        </div>
        <div>
          <span>Est. recoverable</span>
          <strong>{lamportsToSol(totalLamports)} SOL</strong>
        </div>
      </div>
      <small className="helper">
        Recoverable SOL is the rent deposit currently held by each eligible account, read from the chain. It's an estimate
        until a transaction confirms.
      </small>

      {eligible.length === 0 ? (
        <div className="notice">
          <span className="notice-icon">ⓘ</span>
          <div>
            <strong>{scanned === 0 ? "No token accounts found" : "No empty accounts can be closed"}</strong>
            <p>
              {scanned === 0
                ? "This wallet has no token accounts, so there is nothing to reclaim."
                : "Every token account in this wallet either holds tokens or has a reason it can't be closed (listed below)."}
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="section-heading">Accounts you can close</div>
          <div className="tool-actions">
            <button type="button" className="text-button" onClick={onSelectAll}>
              Select all
            </button>
            <button type="button" className="text-button" onClick={onSelectNone}>
              Select none
            </button>
          </div>
          <div className="account-list">
            {eligible.map((account) => (
              <label className="check-row account-row" key={account.address}>
                <input type="checkbox" checked={selected.has(account.address)} onChange={() => onToggle(account.address)} />
                <span className="account-main">
                  <strong>{tokenLabel(account.mint, known)}</strong>
                  <small>
                    <a href={explorerAddress(account.address)} target="_blank" rel="noopener noreferrer">
                      {shorten(account.address, 6, 6)} ↗
                    </a>{" "}
                    · {account.programLabel} · {lamportsToSol(account.lamports)} SOL
                  </small>
                  {account.notes.map((note) => (
                    <small key={note}>{note}</small>
                  ))}
                  {account.caution && <small className="account-caution">⚠ {account.caution}</small>}
                </span>
              </label>
            ))}
          </div>

          <dl className="cost-list">
            <dt>Selected</dt>
            <dd>
              {selectedAccounts.length} of {eligible.length} accounts
            </dd>
            <dt>Est. rent returned to your wallet</dt>
            <dd>{lamportsToSol(sumLamports(selectedAccounts))} SOL</dd>
          </dl>

          <button type="button" className="primary" disabled={selectedAccounts.length === 0} onClick={onReview}>
            Review {selectedAccounts.length} account{selectedAccounts.length === 1 ? "" : "s"} <span>→</span>
          </button>
          <small className="helper">Nothing is sent yet. You'll review the exact accounts and fees first.</small>
        </>
      )}

      {ineligible.length > 0 && (
        <details className="account-ineligible">
          <summary>
            {ineligible.length} account{ineligible.length === 1 ? "" : "s"} can't be closed
          </summary>
          <ul className="tool-list">
            {ineligible.map((account) => (
              <li key={account.address}>
                <strong>{tokenLabel(account.mint, known)}</strong> ({shorten(account.address, 6, 6)})
                <br />
                {account.reasons.join(" ")}
              </li>
            ))}
          </ul>
        </details>
      )}

      <button type="button" className="text-button" onClick={onRescan}>
        Scan again
      </button>
    </>
  );
}
