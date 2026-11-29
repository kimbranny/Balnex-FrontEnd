// Landing sections for the create page. Presentational only (no hooks, no data): every statement
// describes what the app actually does, and no statistics are shown.

export function Hero({ connected, address, network, onCreate, onConnect }) {
  return (
    <section className="hero">
      <div className="status">
        <span className="status-dot" />
        SOLANA TOKEN LAUNCHPAD · {String(network).toUpperCase()}
      </div>
      <h1>
        Launch your own<span> token.</span>
      </h1>
      <p className="hero-sub">
        Create an SPL token, lock down its authorities, open a Raydium liquidity pool and manage it, all from one place.
        No code. You approve every transaction in your own wallet.
      </p>
      <div className="hero-actions">
        <button type="button" className="primary hero-cta" onClick={onCreate}>
          Create token <span aria-hidden="true">→</span>
        </button>
        {connected ? (
          <span className="hero-wallet" role="status">
            <span className="status-dot" /> Wallet connected · {address}
          </span>
        ) : (
          <button type="button" className="secondary-button hero-cta" onClick={onConnect}>
            Connect wallet
          </button>
        )}
      </div>
      <ul className="hero-trust">
        <li>Non-custodial: BALNEX never sees your keys</li>
        <li>Every transaction reviewed and signed by you</li>
        <li>Results shown only after on-chain confirmation</li>
      </ul>
    </section>
  );
}

const JOURNEY = [
  { title: "Connect", text: "Link Phantom or another Solana wallet. Your active network is always shown." },
  { title: "Create", text: "Name, symbol, supply and decimals. Add a logo and links when metadata hosting is enabled." },
  { title: "Secure", text: "Keep or permanently revoke mint, freeze and update authority, with a clear explanation of each." },
  { title: "Open a pool", text: "Review a Raydium CPMM pool: starting price, costs and a simulation before anything is signed." },
  { title: "Manage liquidity", text: "Add or remove liquidity by percentage, with slippage limits and a transaction preview." },
  { title: "Track it", text: "A dashboard with live reserves, your LP position and history, read from the chain." },
];

export function Journey() {
  return (
    <section className="landing-section" aria-labelledby="journey-title">
      <div className="section-heading" id="journey-title">
        How it works
      </div>
      <ol className="journey">
        {JOURNEY.map((step, i) => (
          <li key={step.title} className="journey-step">
            <span className="journey-num" aria-hidden="true">
              {i + 1}
            </span>
            <strong>{step.title}</strong>
            <p>{step.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

const FEATURES = [
  { icon: "◆", title: "Real on-chain tokens", text: "SPL mint, token account and supply created in one confirmed transaction, with explorer links." },
  { icon: "🔒", title: "Authority control", text: "Revoke mint, freeze and update authority, and see exactly what each choice means before you sign." },
  { icon: "◈", title: "Raydium CPMM pools", text: "Create a Token/SOL pool with a cost breakdown and a pre-sign simulation." },
  { icon: "⇄", title: "Add & remove liquidity", text: "Percentage-based deposits and withdrawals with slippage protection and your real LP balance." },
  { icon: "◉", title: "Verified pool dashboard", text: "Status, reserves, holders and history come from the chain. Unavailable data says so instead of guessing." },
  { icon: "↗", title: "Live trending", text: "Market activity pulled from DexScreener, never fabricated." },
];

export function Features() {
  return (
    <section className="landing-section" aria-labelledby="features-title">
      <div className="section-heading" id="features-title">
        What you get
      </div>
      <div className="feature-grid">
        {FEATURES.map((f) => (
          <article key={f.title} className="feature-card">
            <span className="feature-icon" aria-hidden="true">
              {f.icon}
            </span>
            <strong>{f.title}</strong>
            <p>{f.text}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
