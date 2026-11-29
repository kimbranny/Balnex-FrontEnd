// Maps the human-readable stage text of a transaction flow to a step in the progress bar.
export const TX_STEPS = ["Build", "Check", "Approve", "Send", "Confirm"];

export function txStageIndex(stage) {
  const s = String(stage || "").toLowerCase();
  if (!s) return -1;
  if (/building|rebuilding|preparing|checking the rpc/.test(s)) return 0;
  if (/inspect|simulat|checking your/.test(s)) return 1;
  if (/phantom|approval|wallet/.test(s)) return 2;
  if (/sending|submitting/.test(s)) return 3;
  if (/confirm|refreshing|verifying/.test(s)) return 4;
  return 0;
}
