import { useEffect, useState } from "react";
import { authoriseWaiting, dismissLockIssues, getLockAuthView, subscribeLockAuth } from "../lib/lifecycleClient";

// Shown ONLY when a launch-lock update needs attention. The wallet signature it asks for is a MESSAGE that proves you control the
// wallet: no transaction, no cost. Until updates are recorded the launch lock stays where it was, i.e. locked, never unlocked.
const LABELS = {
  tokenCreated: "token created",
  abandon: "launch abandoned",
  poolPending: "pool creation sent",
  poolRunning: "pool verified",
  addPending: "add liquidity sent",
  removalPending: "withdrawal sent",
  removalVerified: "withdrawal verified",
  interrupted: "operation interrupted",
  adoptExisting: "existing pool",
  release: "reservation released",
  acquire: "launch reserved",
};
const names = (items) => [...new Set(items.map((w) => LABELS[w.action] || w.action))].join(", ");

export default function LockAuthNotice() {
  const [view, setView] = useState(getLockAuthView());
  useEffect(() => {
    setView(getLockAuthView());
    return subscribeLockAuth(setView);
  }, []);
  const finalizing = view.waiting.filter((w) => w.finalizing);
  const remains = view.waiting.filter((w) => w.remains);
  const needSignature = view.waiting.filter((w) => !w.finalizing && !w.remains);
  // Only when an attempt already failed, or an update has been waiting a while: a fresh update that is about to be recorded
  // (or is waiting for a transaction to finish) must not flash a notice.
  const stale = needSignature.some((w) => w.lastReason || Date.now() - w.createdAt > 8000);
  const showSignature = needSignature.length > 0 && !view.txActive && Boolean(view.blocked || (stale && !view.working));
  if (!showSignature && finalizing.length === 0 && remains.length === 0 && view.issues.length === 0 && !(view.notes?.length > 0) && view.storageOk !== false) return null;
  return (
    <>
      {finalizing.length > 0 ? (
        <div className="notice" role="status">
          <div>
            <strong>Waiting for your withdrawal to finalize</strong>
            <p>Your withdrawal is on-chain but not final yet. BALNEX keeps checking by itself and will release the launch lock only after it is verified. Nothing for you to do.</p>
          </div>
        </div>
      ) : null}
      {remains.length > 0 ? (
        <div className="notice" role="status">
          <div>
            <strong>Your pool still holds liquidity</strong>
            <p>Other people's liquidity is still in your pool, so your launch stays locked until the whole pool is drained. Your withdrawal record is kept.</p>
            <button type="button" className="text-button" disabled={view.working} onClick={() => authoriseWaiting()}>
              Check again
            </button>
          </div>
        </div>
      ) : null}
      {showSignature ? (
        <div className="notice" role="status">
          <div>
            <strong>Launch lock update waiting for your signature</strong>
            <p>
              {view.blocked?.message || "Approve a message signature in your wallet so the shared launch lock can record: "}
              {!view.blocked ? names(needSignature) : ""}
            </p>
            <small className="helper">This is a message signature only: it sends no transaction and costs nothing. Your launch stays locked until it is recorded.</small>
            <div>
              <button type="button" className="text-button" disabled={view.working} onClick={() => authoriseWaiting()}>
                {view.working ? "Waiting for your wallet…" : "Authorise now"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {view.storageOk === false ? (
        <div className="notice" role="status">
          <div>
            <strong>This browser isn't saving launch-lock updates</strong>
            <p>BALNEX is keeping them in memory only. Keep this tab open until they are recorded; a refresh would lose the ones still waiting.</p>
          </div>
        </div>
      ) : null}
      {view.notes?.length > 0 ? (
        <div className="notice" role="status">
          <div>
            <strong>No launch lock update was needed</strong>
            {view.notes.map((n, i) => (
              <p key={i}>{n.message}</p>
            ))}
            <button type="button" className="text-button" onClick={dismissLockIssues}>
              Dismiss
            </button>
          </div>
        </div>
      ) : null}
      {view.issues.length > 0 ? (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Launch lock update not accepted</strong>
            {view.issues.map((issue, i) => (
              <p key={i}>{issue.message}</p>
            ))}
            <button type="button" className="text-button" onClick={dismissLockIssues}>
              Dismiss
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
