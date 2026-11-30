import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function Swap() {
  return (
    <ToolShell slug="swap">
      <ToolInfoList
        title="What it will do"
        items={[
          "Let you choose the tokens to swap and enter an amount.",
          "Fetch real quotes from Jupiter and show the estimated output, price impact, slippage, route and fees.",
          "Refresh the quote when your inputs change and warn you when a quote has gone stale.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Only live quotes will be shown. There will be no placeholder prices.",
          "You review and sign the swap in your wallet. A failed swap will be reported as failed.",
          "Swap availability on Devnet has not been confirmed yet. It may only work on Mainnet.",
        ]}
      />
    </ToolShell>
  );
}
