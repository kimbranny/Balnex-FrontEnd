import { useToast } from "./Toast";

// Expandable technical details for a failed transaction. Contains no keys or seed
// phrases; only error text, program logs, signature and RPC status.
export default function Diagnostics({ data }) {
  const notify = useToast();
  if (!data) return null;

  const text = JSON.stringify(data, null, 2);

  function copy() {
    navigator.clipboard?.writeText(text).then(
      () => notify("Diagnostics copied.", "success"),
      () => notify("Couldn't copy automatically.", "error")
    );
  }

  return (
    <div className="diagnostics">
      <button type="button" className="primary diag-copy" onClick={copy}>
        Copy technical details
      </button>
      <details open>
        <summary>Technical details (tap to hide)</summary>
        <pre className="diag-pre">{text}</pre>
      </details>
    </div>
  );
}
