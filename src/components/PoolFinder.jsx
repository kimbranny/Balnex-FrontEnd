import { useState } from "react";
import { CLUSTER } from "../config";
import { discoverPools, planRecordFor, recordFromDiscovery } from "../lib/poolDiscovery";
import { buildDiscoveryContext, isAddress } from "../lib/poolDiscoveryChain";
import { fromRawUnits, shorten } from "../lib/utils";

// Finds existing Raydium CPMM pools on-chain (read-only) so a pool isn't lost when browser storage is cleared.
// Every result has already been verified against the chain; adding one only saves a local record, which is
// verified again before Add or Remove Liquidity can use it. Nothing is signed or sent here.
export default function PoolFinder({ connection, publicKey, records, onAdopt }) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState("");
  const owner = publicKey.toBase58();

  async function run(kind, value) {
    setBusy(kind);
    setMessage("");
    setResult(null);
    try {
      const ctx = await buildDiscoveryContext(connection);
      const found = await discoverPools(connection, { kind, value, owner }, ctx);
      if (!found.ok) setMessage(found.message);
      else setResult({ ...found, ctx });
    } catch (err) {
      setMessage(`Search couldn't finish: ${err?.message || err}`);
    } finally {
      setBusy("");
    }
  }

  function handleSearch(event) {
    event.preventDefault();
    const value = query.trim();
    if (!isAddress(value)) {
      setMessage("Enter a valid pool address or token mint address.");
      return;
    }
    run("auto", value);
  }

  return (
    <details className="diagnostics">
      <summary>Find an existing pool</summary>
      <p className="muted">
        Search Solana {CLUSTER === "devnet" ? "Devnet" : "Mainnet"} by pool address or token mint, or scan your wallet. This only reads
        the chain. Nothing is signed or sent.
      </p>
      <form className="field" onSubmit={handleSearch}>
        <label htmlFor="pool-find">Pool address or token mint</label>
        <input id="pool-find" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Paste an address" autoComplete="off" spellCheck="false" />
        <div className="button-row">
          <button type="submit" className="secondary-button compact" disabled={Boolean(busy)}>
            {busy === "auto" ? "Searching…" : "Search"}
          </button>
          <button type="button" className="secondary-button compact" disabled={Boolean(busy)} onClick={() => run("wallet", owner)}>
            {busy === "wallet" ? "Scanning…" : "Scan my wallet"}
          </button>
        </div>
      </form>

      {message && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>{message}</strong>
          </div>
        </div>
      )}

      {result && (
        <div role="status">
          {result.pools.length === 0 && (
            <p className="helper">
              {result.complete
                ? "No pools were found for this search."
                : "No pools were found, but the search was incomplete, so this does not mean none exist."}
            </p>
          )}
          {result.issues.length > 0 && (
            <div className="notice">
              <div>
                <strong>Search incomplete</strong>
                {result.issues.map((issue) => (
                  <p key={issue}>{issue}</p>
                ))}
              </div>
            </div>
          )}
          {result.pools.map((item) => {
            const pool = item.pool;
            const plan = item.status === "verified" ? planRecordFor(pool, owner, records) : null;
            return (
              <div className="pool-panel" key={item.poolId}>
                <div className="pool-head">
                  <strong>
                    {pool?.tokenMint ? `${shorten(pool.tokenMint, 4, 4)} / SOL` : shorten(item.poolId, 6, 6)}
                  </strong>
                  <div className="badges">
                    <span className="badge">{CLUSTER === "devnet" ? "Devnet" : "Mainnet"}</span>
                    <span className={item.status === "verified" ? "badge badge-ok" : "badge badge-warn"}>
                      {item.status === "verified" ? "✓ Verified on-chain" : item.status === "unsupported" ? "Unsupported pair" : item.status === "error" ? "Couldn't check" : "Not a valid pool"}
                    </span>
                  </div>
                </div>
                <p className="helper">Pool {shorten(item.poolId, 8, 8)}</p>
                {item.reason && <p className="helper">{item.reason}</p>}
                {item.status === "verified" && (
                  <dl className="pool-grid">
                    <div>
                      <dt>Your LP tokens</dt>
                      <dd>{item.lpBalanceRaw === null || item.lpBalanceRaw === undefined ? "Unknown" : fromRawUnits(item.lpBalanceRaw, pool.lpDecimals)}</dd>
                    </div>
                    <div>
                      <dt>Pool holds</dt>
                      <dd>
                        {fromRawUnits(pool.vaultTokenRaw, 0)} token units
                        <br />
                        <small>{fromRawUnits(pool.vaultSolRaw, 9)} SOL</small>
                      </dd>
                    </div>
                  </dl>
                )}
                {item.status === "verified" && pool.statusBits !== 0 && (
                  <p className="helper">Raydium has disabled some actions on this pool (status {pool.statusBits}).</p>
                )}
                {plan?.action === "add" && (
                  <button type="button" className="secondary-button compact" onClick={() => onAdopt(recordFromDiscovery(pool, owner, CLUSTER, result.ctx.programId))}>
                    Manage this pool
                  </button>
                )}
                {plan?.action === "exists" && <p className="helper">Already in your pools above.</p>}
                {plan?.action === "conflict" && (
                  <p className="helper">
                    A different pool for this token ({shorten(plan.existingPoolId, 6, 6)}) is already in your list. BALNEX manages one pool per token, so this one is not added.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </details>
  );
}
