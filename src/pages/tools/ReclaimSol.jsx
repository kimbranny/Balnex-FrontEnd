import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function ReclaimSol() {
  return (
    <ToolShell slug="reclaim">
      <ToolInfoList
        title="What it will do"
        items={[
          "Scan your connected wallet for empty token accounts (standard SPL Token, and Token-2022 where compatible).",
          "Show a read-only result first: how many accounts are eligible and the estimated SOL you could recover.",
          "Let you select or deselect accounts and review them before anything is sent.",
          "Close only the accounts verified as safe, returning their rent deposit to your wallet.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Accounts with a balance, an unresolved authority, an incompatible extension or uncertain eligibility are never closed.",
          "The recoverable amount is an estimate from on-chain data until the transaction is confirmed.",
          "Every transaction needs your approval in your wallet. BALNEX never holds your keys or assets.",
        ]}
      />
    </ToolShell>
  );
}
