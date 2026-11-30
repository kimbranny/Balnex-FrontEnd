import { SERVICE_FEE_SOL, getTool, isAvailable } from "../../tools/registry";
import NetworkNotice from "./NetworkNotice";
import ToolStatusBadge from "./ToolStatusBadge";
import "../../styles/tools.css";

// Shared frame for every tool page: back link, title, status badge, network label and the
// tool's own content (children).
//
// "coming-soon" tools are informational: nothing connects to a wallet, and the fee summary and
// a disabled button are shown. Available tools ("beta") render their own working UI and carry
// an honest note that they haven't been tested on-chain yet.
export default function ToolShell({ slug, children }) {
  const tool = getTool(slug);
  if (!tool) return null;
  const available = isAvailable(tool);

  return (
    <section className="panel tool-page">
      <a className="tool-back" href="#/tools">
        ← All tools
      </a>

      <div className="panel-top">
        <div>
          <span className="eyebrow">ECOSYSTEM TOOLS</span>
          <h2>{tool.title}</h2>
        </div>
        <span className="panel-icon" aria-hidden="true">
          {tool.icon}
        </span>
      </div>

      <ToolStatusBadge status={tool.status} />
      <p className="muted tool-summary">{tool.summary}</p>

      <NetworkNotice />

      {available ? (
        <div className="notice">
          <span className="notice-icon">✦</span>
          <div>
            <strong>Beta: not yet tested on-chain</strong>
            <p>
              This tool sends real transactions from your wallet. It hasn't been tested on-chain yet, so try it on Devnet
              first and read every step before you approve.
            </p>
          </div>
        </div>
      ) : (
        <div className="notice">
          <span className="notice-icon">✦</span>
          <div>
            <strong>Not available yet</strong>
            <p>This tool is still being built. Nothing on this page connects to your wallet or sends a transaction.</p>
          </div>
        </div>
      )}

      {children}

      {!available && (
        <>
          <div className="section-heading">Fees</div>
          <dl className="cost-list">
            <dt>BALNEX service fee</dt>
            <dd>{SERVICE_FEE_SOL} SOL</dd>
            <dt>Solana network fee</dt>
            <dd>Shown separately before you sign</dd>
          </dl>

          <button className="primary" type="button" disabled>
            Coming soon
          </button>
        </>
      )}
    </section>
  );
}
