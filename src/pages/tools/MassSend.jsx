import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function MassSend() {
  return (
    <ToolShell slug="send">
      <ToolInfoList
        title="What it will do"
        items={[
          "Let you pick several supported assets and a quantity for each, and send them to one destination wallet.",
          "Validate the destination address before anything can be signed.",
          "Group transfers into as few transactions as fit within Solana's transaction size limits.",
          "Show the estimated fees and the number of transactions, then let you review every transfer.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Nothing is sent silently. Every transaction needs your approval in your wallet.",
          "Progress and the result of each transaction are shown separately.",
          "If only some transactions succeed, it will say so instead of reporting full success.",
        ]}
      />
    </ToolShell>
  );
}
