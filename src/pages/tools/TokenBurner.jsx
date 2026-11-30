import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function TokenBurner() {
  return (
    <ToolShell slug="burner">
      <ToolInfoList
        title="What it will do"
        items={[
          "List the tokens in your wallet with name, symbol, mint address, balance and any available metadata.",
          "Let you pick tokens and burn a full balance or a quantity you choose, where the token supports it.",
          "Show a review panel with the estimated fees before you sign.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Burning permanently destroys tokens and cannot be undone. Explicit confirmation will be required.",
          "Burning is not the same as closing an empty token account. Burning does not always give SOL back.",
          "Nothing is ever burned automatically. Frozen accounts and incompatible tokens will be flagged, not forced.",
          "Liquidity (LP) tokens and tokens from a launch in progress will carry a clear warning.",
        ]}
      />
    </ToolShell>
  );
}
