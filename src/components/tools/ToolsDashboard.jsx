import { TOOLS } from "../../tools/registry";
import { buildHash } from "../../lib/router";
import NetworkNotice from "./NetworkNotice";
import ToolStatusBadge from "./ToolStatusBadge";
import "../../styles/tools.css";

export default function ToolsDashboard() {
  return (
    <section className="panel tool-page">
      <div>
        <span className="eyebrow">ECOSYSTEM TOOLS</span>
        <h2>Wallet &amp; creator tools</h2>
        <p className="muted">
          Utilities for managing your Solana wallet, built one at a time. Tools marked Coming soon aren't available yet. Beta tools are built but haven't been tested on-chain yet.
        </p>
      </div>

      <NetworkNotice />

      <div className="tools-grid">
        {TOOLS.map((tool) => (
          <a className="tool-card" key={tool.slug} href={buildHash("tools", tool.slug)}>
            <span className="panel-icon" aria-hidden="true">
              {tool.icon}
            </span>
            <span className="tool-card-body">
              <strong>{tool.title}</strong>
              <span className="tool-card-summary">{tool.summary}</span>
              <ToolStatusBadge status={tool.status} />
            </span>
          </a>
        ))}
      </div>

      <div className="tool-quick">
        <span>Already available:</span>
        <a href={buildHash("create")}>Create Token</a>
        <a href={buildHash("tokens")}>My Tokens</a>
        <a href={buildHash("liquidity")}>Liquidity</a>
        <a href={buildHash("trending")}>Trending</a>
      </div>
    </section>
  );
}
