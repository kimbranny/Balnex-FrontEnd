import { PHANTOM_NOTE } from "../lib/network";
import { useNetworkCheck } from "../lib/useNetworkCheck";

// Shown only when something needs attention. A confirmed mismatch blocks transactions; an
// unverifiable RPC is just a heads-up and blocks nothing.
export default function NetworkBanner() {
  const { state, recheck } = useNetworkCheck();

  if (state.status === "mismatch") {
    return (
      <div className="notice notice-error" role="alert">
        <div>
          <strong>RPC cluster mismatch: transactions are blocked</strong>
          <p>{state.message}</p>
          <small className="helper">{PHANTOM_NOTE}</small>
        </div>
      </div>
    );
  }

  if (state.status === "unknown") {
    return (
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

  return null;
}
