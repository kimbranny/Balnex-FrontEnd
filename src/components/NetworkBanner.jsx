import { CLUSTER, CONFIG_WARNINGS } from "../config";
import { PHANTOM_NOTE } from "../lib/network";
import { useNetworkCheck } from "../lib/useNetworkCheck";

// On Mainnet a permanent real-funds notice is shown. Beyond that, shown only when something needs attention:
// a confirmed mismatch blocks transactions; an unverifiable RPC is just a heads-up and blocks nothing.
export default function NetworkBanner() {
  const { state, recheck } = useNetworkCheck();

  const mainnetNote =
    CLUSTER === "mainnet" ? (
      <div className="notice" role="status">
        <div>
          <strong>Solana Mainnet: real funds</strong>
          <p>Transactions here use real SOL and real tokens and can't be undone. Check every amount and address before you approve in your wallet.</p>
        </div>
      </div>
    ) : null;

  let status = null;
  if (state.status === "mismatch") {
    status = (
      <div className="notice notice-error" role="alert">
        <div>
          <strong>RPC cluster mismatch: transactions are blocked</strong>
          <p>{state.message}</p>
          <small className="helper">{PHANTOM_NOTE}</small>
        </div>
      </div>
    );
  } else if (state.status === "unknown") {
    status = (
      <div className="notice" role="status">
        <span className="notice-icon">ⓘ</span>
        <div>
          <strong>Couldn't verify the RPC cluster</strong>
          <p>{state.message}</p>
          <button type="button" className="text-button" onClick={recheck}>
            Check again
          </button>
        </div>
      </div>
    );
  }

  const configNote = CONFIG_WARNINGS.length ? (
    <div className="notice" role="status">
      <div>
        <strong>Configuration notice</strong>
        {CONFIG_WARNINGS.map((warning) => (
          <p key={warning}>{warning}</p>
        ))}
      </div>
    </div>
  ) : null;

  if (!mainnetNote && !status && !configNote) return null;
  return (
    <>
      {mainnetNote}
      {configNote}
      {status}
    </>
  );
}
