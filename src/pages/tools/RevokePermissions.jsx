import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function RevokePermissions() {
  return (
    <ToolShell slug="revoke">
      <ToolInfoList
        title="What it will do"
        items={[
          "List supported permissions tied to your wallet, such as token delegate approvals and mint or freeze authorities you hold.",
          "Explain what each revocation changes before you confirm it.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Only permissions verified on-chain will be shown.",
          "Revoking a delegate approval is different from revoking a mint or freeze authority. They will be kept apart and explained separately.",
          "Nothing is revoked without your explicit confirmation and wallet approval.",
        ]}
      />
      <div className="notice">
        <span className="notice-icon">ⓘ</span>
        <div>
          <strong>Your own tokens</strong>
          <p>
            To revoke mint, freeze or update authority on a token you created with BALNEX, use{" "}
            <a href="#/tokens">My Tokens</a>. That feature already exists and is separate from this tool.
          </p>
        </div>
      </div>
    </ToolShell>
  );
}
