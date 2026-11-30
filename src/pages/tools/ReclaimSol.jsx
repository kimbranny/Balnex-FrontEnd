import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";
import ReclaimResults from "../../components/tools/reclaim/ReclaimResults";
import ReclaimReview from "../../components/tools/reclaim/ReclaimReview";
import ReclaimProgress from "../../components/tools/reclaim/ReclaimProgress";
import { useReclaim } from "../../lib/useReclaim";

export default function ReclaimSol() {
  const flow = useReclaim();
  const { phase } = flow;

  return (
    <ToolShell slug="reclaim">
      {!flow.connected && (
        <div className="notice">
          <span className="notice-icon">ⓘ</span>
          <div>
            <strong>Connect your wallet</strong>
            <p>Use the wallet button at the top of the page. Scanning only reads your token accounts; it never sends anything.</p>
          </div>
        </div>
      )}

      {flow.connected && (phase === "idle" || phase === "scanning") && (
        <>
          {flow.scanError && (
            <div className="notice notice-error" role="alert">
              <div>
                <strong>Couldn't scan your wallet</strong>
                <p>{flow.scanError}</p>
              </div>
            </div>
          )}
          <button type="button" className="primary" disabled={phase === "scanning"} onClick={flow.runScan}>
            {phase === "scanning" ? (
              <>
                <span className="spinner" aria-hidden="true" /> Scanning your token accounts…
              </>
            ) : (
              "Scan my wallet"
            )}
          </button>
          <small className="helper">A scan is read-only. It never sends a transaction.</small>
        </>
      )}

      {flow.connected && phase === "scanned" && flow.scan && (
        <ReclaimResults
          scan={flow.scan}
          selected={flow.selected}
          selectedAccounts={flow.selectedAccounts}
          onToggle={flow.toggle}
          onSelectAll={flow.selectAll}
          onSelectNone={flow.selectNone}
          onReview={flow.startReview}
          onRescan={flow.runScan}
        />
      )}

      {flow.connected && phase === "review" && (
        <ReclaimReview
          accounts={flow.selectedAccounts}
          review={flow.review}
          onBack={flow.backToResults}
          onRetryEstimate={flow.startReview}
          onConfirm={flow.confirmClose}
        />
      )}

      {flow.connected && (phase === "running" || phase === "finished") && (
        <ReclaimProgress
          runs={flow.runs}
          balances={flow.balances}
          finished={phase === "finished"}
          onRetry={flow.retryRemaining}
          onRescan={flow.runScan}
        />
      )}

      <ToolInfoList
        title="How it works"
        items={[
          "Scans your wallet for token accounts (standard SPL Token, and Token-2022 where compatible).",
          "Only empty accounts with no unresolved authorities and no unrecognised extensions are offered. Everything else is listed with the reason.",
          "You choose the accounts, review the exact cost, then approve each transaction in your wallet. BALNEX never holds your keys or assets.",
          "Success is reported only after the accounts are confirmed closed on-chain.",
        ]}
      />
    </ToolShell>
  );
}
