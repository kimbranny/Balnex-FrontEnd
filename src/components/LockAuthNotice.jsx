import { useEffect, useState } from "react";
import { authoriseWaiting, dismissLockIssues, getLockAuthView, subscribeLockAuth } from "../lib/lifecycleClient";

// Shown ONLY when a launch-lock update is waiting for a signature (declined, rate limited, offline, expired) or the lock
// refused one. The wallet signature it asks for is a MESSAGE that proves you control the wallet: no transaction, no cost.
// Until the waiting updates are authorised the launch lock stays where it was, i.e. locked, never unlocked.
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

export default function LockAuthNotice() {
  const [view, setView] = useState(getLockAuthView());
  useEffect(() => {
    setView(getLockAuthView());
    return subscribeLockAuth(setView);
  }, []);
  const waiting = view.waiting.length > 0 && Boolean(view.blocked || !view.working);
  if (!waiting && view.issues.length === 0) return null;
  return (
    <>
      {waiting ? (
        <div className="notice" role="status">
          <div>
            <strong>Launch lock update waiting for your signature</strong>
            <p>
              {view.blocked?.message || "Approve a message signature in your wallet so the shared launch lock can record: "}
              {!view.blocked ? [...new Set(view.waiting.map((w) => LABELS[w.action] || w.action))].join(", ") : ""}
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
