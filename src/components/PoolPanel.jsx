import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { useEffect, useState } from "react";
import { CLUSTER } from "../config";
import { readMetadata } from "../lib/metadata";
import { currentPrices, fmtAmount, gmgnUrl, initialPrices, lpShare, positionPnl, poolStatusBadge } from "../lib/poolMetrics";
import { useMetric } from "../lib/useMetric";
import { explorerAddress, explorerTx, fromRawUnits, shorten } from "../lib/utils";
import { useToast } from "./Toast";
import { PoolActivity, TokenStats } from "./Analytics";

const NETWORK = CLUSTER === "devnet" ? "Devnet" : "Mainnet";
const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString() : "never");
const fmt = (n, max = 6) => Number(n).toLocaleString(undefined, { maximumFractionDigits: max });

function CopyRow({ label, value, href }) {
  const notify = useToast();
  function copy() {
    navigator.clipboard?.writeText(value).then(
      () => notify(`${label} copied.`, "success"),
      () => notify("Couldn't copy automatically.", "error")
    );
  }
  return (
    <div className="copy-row">
      <span>{label}</span>
      <code title={value}>{shorten(value, 8, 8)}</code>
      <button type="button" className="text-button" onClick={copy}>
        Copy
      </button>
      <a href={href} target="_blank" rel="noopener noreferrer">
        ↗
      </a>
    </div>
  );
}

// Verified pool details. Everything shown here comes from the chain check in lib/pools,
// except the initial deposit amounts, which come from the confirmed creation record.
export default function PoolPanel({ record, verified, onRemove, onAdd, onForget, onRefresh }) {
  const label = record.symbol ? `$${record.symbol}` : shorten(record.mint, 4, 4);

  if (verified?.status === "emptied" || (verified?.status === "verified" && record.removedAt && verified.lpRaw === 0n)) {
    return (
      <div className="pool-panel">
        <div className="pool-head">
          <strong>{label} / SOL</strong>
          <div className="badges">
            <span className="badge">{CLUSTER === "devnet" ? "Devnet" : "Mainnet"}</span>
            <span className="badge">Liquidity removed</span>
          </div>
        </div>
        <p className="helper">This launch is complete. The pool is kept here as history.</p>
        <CopyRow label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
        {record.signature && <CopyRow label="Creation tx" value={record.signature} href={explorerTx(record.signature)} />}
        {record.removalSignature && (
          <CopyRow label="Removal tx" value={record.removalSignature} href={explorerTx(record.removalSignature)} />
        )}
      </div>
    );
  }

  if (verified?.status && verified.status !== "verified") {
    return (
      <div className="pool-panel pool-unavailable">
        <div className="pool-head">
          <strong>{label} / SOL</strong>
          <span className="badge badge-warn">{poolStatusBadge(verified).label}</span>
        </div>
        <p className="helper">{verified.message}</p>
        <p className="helper">Management is locked for this pool until the chain confirms it.</p>
        <button type="button" className="text-button" onClick={onForget}>
          Remove from this list
        </button>
      </div>
    );
  }

  if (!verified) {
    return (
      <div className="pool-panel" aria-busy="true">
        <div className="pool-head">
          <strong>{label} / SOL</strong>
          <span className="badge">Verifying on-chain…</span>
        </div>
        <div className="skeleton" />
      </div>
    );
  }

  return <VerifiedPool record={record} verified={verified} label={label} onRemove={onRemove} onAdd={onAdd} onRefresh={onRefresh} />;
}

// Token logo from the on-chain metadata URI (off-chain JSON "image", https only). Falls back to a
// letter avatar when none is readable. Read-only.
function TokenLogo({ mint, symbol }) {
  const { connection } = useConnection();
  const [failed, setFailed] = useState(false);
  const m = useMetric(`logo:${mint}`, async () => {
    const meta = await readMetadata(connection, new PublicKey(mint));
    const uri = meta.status === "ok" ? String(meta.uri || "").replace(/\0/g, "").trim() : "";
    if (!/^https:\/\//i.test(uri)) return { image: null };
    const res = await fetch(uri, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return { image: null };
    const json = await res.json();
    return { image: typeof json.image === "string" && /^https:\/\//i.test(json.image) ? json.image : null };
  });
  const letter = (symbol || "?").slice(0, 1).toUpperCase();
  return m.data?.image && !failed ? (
    <img className="pool-logo" src={m.data.image} alt={`${symbol || "Token"} logo`} referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  ) : (
    <span className="pool-logo pool-logo-fallback" title="No logo available">
      {letter}
    </span>
  );
}

function Metric({ label, value, sub, tone }) {
  return (
    <div className={`pool-metric ${tone ? `pool-metric-${tone}` : ""}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
      {sub && <small>{sub}</small>}
    </div>
  );
}

// Decimals + total supply. Mounted only while "Pool details" is open, so it costs no RPC call
// until the user asks to see it.
function TokenFacts({ mint, symbol }) {
  const { connection } = useConnection();
  const m = useMetric(`supply:${mint}`, async () => {
    const s = await connection.getTokenSupply(new PublicKey(mint), "confirmed");
    return { decimals: s.value.decimals, supplyRaw: BigInt(s.value.amount) };
  });
  const text = (v) => (m.data ? v : m.loading ? "Loading…" : "Unavailable");
  return (
    <>
      <div><dt>Token decimals</dt><dd>{text(m.data?.decimals)}</dd></div>
      <div>
        <dt>Total supply</dt>
        <dd>{text(m.data && `${fromRawUnits(m.data.supplyRaw, m.data.decimals)} ${symbol || ""}`)}</dd>
      </div>
    </>
  );
}

function FullValue({ label, value, href }) {
  return (
    <>
      <CopyRow label={label} value={value} href={href} />
      <small className="helper mono-wrap">{value}</small>
    </>
  );
}

function VerifiedPool({ record, verified, label, onRemove, onAdd, onRefresh }) {
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const hasLp = verified.lpRaw > 0n;
  const sharePct = (lpShare(verified.lpRaw, verified.lpSupply) ?? 0) * 100;
  const status = poolStatusBadge(verified);
  const price = currentPrices(verified.reserves);
  const initial = { token: Number(record.tokenDeposited), sol: Number(fromRawUnits(BigInt(record.solDeposited), 9)) };
  const startPrice = initialPrices(initial);
  const pnl = positionPnl({ reserves: verified.reserves, lpRaw: verified.lpRaw, lpSupply: verified.lpSupply, initial });
  const gmgn = gmgnUrl(record.mint, CLUSTER);
  const sym = record.symbol || "tokens";
  const ageSec = Math.max(0, Math.round((now - verified.checkedAt) / 1000));

  async function refresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh(); // read-only re-verification; never signs or sends anything
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="pool-panel pool-dashboard">
      <div className="pool-head">
        <div className="pool-identity">
          <TokenLogo mint={record.mint} symbol={record.symbol} />
          <div>
            <strong>{record.name || label}</strong>
            <small className="helper">
              {label} / SOL · Raydium CPMM
            </small>
          </div>
        </div>
        <div className="badges">
          <span className="badge">{NETWORK}</span>
          <span className="badge">CPMM</span>
          <span className={`badge ${status.tone === "ok" ? "badge-ok" : status.tone === "warn" ? "badge-warn" : ""}`}>
            {status.tone === "ok" ? "✓ " : ""}
            {status.label}
          </span>
          <button type="button" className="text-button" onClick={refresh} disabled={refreshing || !onRefresh}>
            {refreshing ? "Refreshing…" : "↻ Refresh"}
          </button>
        </div>
      </div>

      <CopyRow label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
      <small className="helper">
        On-chain data checked at {clock(verified.checkedAt)} ({ageSec}s ago).
      </small>

      <dl className="pool-metrics">
        <Metric label="Pooled SOL" value={`${fmtAmount(verified.reserves.sol)} SOL`} sub="Current reserve" />
        <Metric label={`Pooled ${sym}`} value={fmtAmount(verified.reserves.token)} sub="Current reserve" />
        <Metric
          label="Initial liquidity"
          value={`${fmtAmount(initial.sol)} SOL`}
          sub={`+ ${record.tokenDeposited} ${sym} at creation`}
        />
        <Metric label="Pool ratio" value={price ? `1 SOL = ${fmtAmount(price.tokenPerSol, 4)} ${sym}` : "Unavailable"} />
        <Metric
          label="Token price"
          value={price ? `${fmtAmount(price.solPerToken, 10)} SOL` : "Unavailable"}
          sub="USD: price data unavailable"
        />
        <Metric label="Current liquidity value" value="Unavailable" sub="USD price data unavailable" />
      </dl>

      <div className="pool-pnl">
        <strong>Profit / Loss (estimated)</strong>
        {pnl.available ? (
          <dl className="pool-metrics">
            <Metric label="Unrealized P/L (SOL)" value={`${pnl.pnlSol >= 0 ? "+" : ""}${fmtAmount(pnl.pnlSol)} SOL`} tone={pnl.pnlSol >= 0 ? "ok" : "bad"} />
            <Metric label="ROI" value={`${pnl.roiPercent >= 0 ? "+" : ""}${fmtAmount(pnl.roiPercent, 2)}%`} tone={pnl.roiPercent >= 0 ? "ok" : "bad"} />
            <Metric label="Unrealized P/L (USD)" value="Unavailable" sub="USD price data unavailable" />
          </dl>
        ) : (
          <p className="helper">Unavailable: {pnl.reason}</p>
        )}
        <small className="helper">
          Estimate only: your LP share ({fmt(sharePct, 4)}% of the pool) valued at the pool's own price, versus your initial
          deposit valued at the initial pool price. It isn't a market price and doesn't subtract liquidity already withdrawn.
        </small>
      </div>

      <div className="pool-actions">
        <a className="secondary-button compact" href={explorerAddress(record.poolId)} target="_blank" rel="noopener noreferrer">
          View on Explorer ↗
        </a>
        {gmgn ? (
          <a className="secondary-button compact" href={gmgn} target="_blank" rel="noopener noreferrer">
            View on GMGN ↗
          </a>
        ) : (
          <small className="helper">GMGN: Mainnet tokens only</small>
        )}
      </div>

      {onAdd && (
        <button type="button" className="primary" onClick={onAdd}>
          <span aria-hidden="true">⊕</span> Add Liquidity
        </button>
      )}
      <button type="button" className="danger-button" onClick={onRemove}>
        <span aria-hidden="true">⊖</span> Remove Liquidity
      </button>
      {!hasLp && <small className="helper">This wallet holds no LP tokens for this pool, so there's nothing to withdraw.</small>}

      <details className="pool-details" onToggle={(e) => e.currentTarget.open && setDetailsOpen(true)}>
        <summary>Pool details</summary>
        <div className="pool-details-body">
          <FullValue label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
          <FullValue label="Token mint" value={record.mint} href={explorerAddress(record.mint)} />
          {record.signature ? (
            <FullValue label="Creation tx" value={record.signature} href={explorerTx(record.signature)} />
          ) : (
            <p className="helper">Creation transaction: not recorded.</p>
          )}
          <dl className="pool-grid">
            <div><dt>Network</dt><dd>{NETWORK}</dd></div>
            <div><dt>Pool type</dt><dd>Raydium CPMM</dd></div>
            <div><dt>Pool status</dt><dd>{status.label}</dd></div>
            {detailsOpen ? (
              <TokenFacts mint={record.mint} symbol={record.symbol} />
            ) : null}
            <div><dt>Recorded by BALNEX</dt><dd>{record.createdAt ? new Date(record.createdAt).toLocaleString() : "Unavailable"}</dd></div>
            <div><dt>Initial token liquidity</dt><dd>{record.tokenDeposited}</dd></div>
            <div><dt>Initial SOL liquidity</dt><dd>{fmtAmount(initial.sol)} SOL</dd></div>
            <div><dt>Initial price</dt><dd>{startPrice ? `${fmtAmount(startPrice.solPerToken, 10)} SOL` : "Unavailable"}</dd></div>
            <div><dt>Current token reserve</dt><dd>{fmtAmount(verified.reserves.token)}</dd></div>
            <div><dt>Current SOL reserve</dt><dd>{fmtAmount(verified.reserves.sol)}</dd></div>
            <div><dt>Current price</dt><dd>{price ? `${fmtAmount(price.solPerToken, 10)} SOL` : "Unavailable"}</dd></div>
            <div>
              <dt>Your LP position</dt>
              <dd>
                {fromRawUnits(verified.lpRaw, verified.lpDecimals)}
                <br />
                <small>{hasLp ? `${fmt(sharePct, 4)}% of LP supply` : "No LP tokens in this wallet"}</small>
              </dd>
            </div>
            <div>
              <dt>LP mint</dt>
              <dd>
                <a href={explorerAddress(verified.lpMint)} target="_blank" rel="noopener noreferrer">
                  {shorten(verified.lpMint, 6, 6)} ↗
                </a>
              </dd>
            </div>
          </dl>
          <small className="helper">
            Sources: reserves, LP balance and status are read from the chain at {clock(verified.checkedAt)}. Initial amounts
            and the recorded time come from the record BALNEX saved in this browser after creation was confirmed.
          </small>
        </div>
      </details>

      {/* Heavy on-chain analytics (history pages, holder scan) load only when opened, so merely
          viewing the page never fires them: they are the largest source of RPC traffic. */}
      <details className="pool-details" onToggle={(e) => e.currentTarget.open && setAnalyticsOpen(true)}>
        <summary>Liquidity history &amp; holders (loads on demand)</summary>
        <div className="pool-details-body">
          {analyticsOpen ? (
            <>
              <PoolActivity record={record} symbol={verified.tokenSymbol} />
              <TokenStats mint={record.mint} symbol={verified.tokenSymbol} />
            </>
          ) : null}
        </div>
      </details>
    </div>
  );
}
