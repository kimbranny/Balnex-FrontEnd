import { explorerAddress, explorerTx, shorten } from "../lib/utils";
import { isUnresolved } from "../lib/tokenCreation";

const COPY = {
  submitted: {
    badge: "Submitted, outcome unknown",
    text: "Your token transaction was submitted, but its result isn't confirmed yet. It may still land, so don't create another token. Recheck to find out what happened.",
  },
  confirmed: {
    badge: "Confirmed, not verified",
    text: "The transaction is confirmed on-chain, but the token couldn't be verified yet. Recheck to verify it and continue.",
  },
  failed: {
    badge: "Failed on-chain",
    text: "This transaction failed on-chain, so no token was created. You can try again.",
  },
  expired: {
    badge: "Expired",
    text: "This transaction expired and was never found on-chain, so no token was created. You can try again.",
  },
  mismatch: {
    badge: "Doesn't match the request",
    text: "The transaction confirmed, but the token on-chain doesn't match what you requested. Check the details below before using it.",
  },
};

// Shown on the Create page for a token attempt that isn't finished: its status, the saved
// signature, and a way to recheck. Rechecking only reads the chain; it never sends anything.
export default function TokenAttemptPanel({ attempt, busy, onRecheck, onDismiss }) {
  const copy = COPY[attempt.status] || COPY.submitted;
  const open = isUnresolved(attempt);

  return (
    <div className="pool-panel pool-unavailable" role="status">
      <div className="pool-head">
        <strong>
          {attempt.name} {attempt.symbol ? `($${attempt.symbol})` : ""}
        </strong>
        <span className="badge badge-warn">{copy.badge}</span>
      </div>
      <p className="helper">{copy.text}</p>

      {attempt.status === "mismatch" && Array.isArray(attempt.problems) && (
        <ul className="tool-list">
          {attempt.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}

      <p className="helper">
        Token address:{" "}
        <a href={explorerAddress(attempt.mint)} target="_blank" rel="noopener noreferrer">
          {shorten(attempt.mint, 6, 6)} ↗
        </a>
        {attempt.signature && (
          <>
            {" "}
            · Transaction:{" "}
            <a href={explorerTx(attempt.signature)} target="_blank" rel="noopener noreferrer">
              {shorten(attempt.signature, 6, 6)} ↗
            </a>
          </>
        )}
      </p>

      {open && (
        <button type="button" className="text-button" disabled={busy} onClick={onRecheck}>
          {busy ? "Checking…" : "Recheck on-chain"}
        </button>
      )}
      {!open && (
        <button type="button" className="text-button" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  );
}
