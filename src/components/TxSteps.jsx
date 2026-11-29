import { TX_STEPS, txStageIndex } from "../lib/txStages";

// Progress strip for a running transaction flow. Presentational: it only reflects the stage text
// the flow already reports; it never triggers anything.
export default function TxSteps({ stage, failed = false }) {
  const current = txStageIndex(stage);
  if (current < 0 && !failed) return null;
  return (
    <ol className="tx-steps" aria-label="Transaction progress">
      {TX_STEPS.map((label, i) => {
        const state = failed && i === Math.max(current, 0) ? "failed" : i < current ? "done" : i === current ? "active" : "todo";
        return (
          <li key={label} className={`tx-step tx-step-${state}`} aria-current={state === "active" ? "step" : undefined}>
            <span className="tx-dot" aria-hidden="true">
              {state === "done" ? "✓" : state === "failed" ? "!" : i + 1}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}
