import { CLUSTER } from "../config";
import { canForgetRecord, isRecoveryRecord } from "../lib/poolRecovery";
import { explorerAddress, explorerTx, fromRawUnits, shorten } from "../lib/utils";
import { useToast } from "./Toast";
import { PoolActivity, PoolReserves, TokenStats } from "./Analytics";
import VerifyOnChain from "./VerifyOnChain";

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
export default function PoolPanel({ record, verified, onAdd, onRemove, onForget, onRecheck }) {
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
        <VerifyOnChain record={record} />
      </div>
    );
  }

  if (verified?.status && verified.status !== "verified") {
    const recovering = isRecoveryRecord(record);
    return (
      <div className="pool-panel pool-unavailable">
        <div className="pool-head">
          <strong>{label} / SOL</strong>
          <span className="badge badge-warn">{recovering ? "Submitted, not verified" : "Not verified"}</span>
        </div>
        <p className="helper">{verified.message}</p>
        {recovering && (
          <>
            <CopyRow label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
            {record.signature && <CopyRow label="Creation tx" value={record.signature} href={explorerTx(record.signature)} />}
          </>
        )}
        <VerifyOnChain record={record} />
        <p className="helper">Management is locked for this pool until the chain confirms it.</p>
        {recovering && onRecheck && (
          <button type="button" className="text-button" onClick={onRecheck}>
            Recheck on-chain
          </button>
        )}
        {canForgetRecord(record, verified.status) && (
          <button type="button" className="text-button" onClick={onForget}>
            Remove from this list
          </button>
        )}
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

  const hasLp = verified.lpRaw > 0n;
  const withdrawable = verified.lpWithdrawableRaw ?? verified.lpRaw;
  const otherLp = verified.lpOtherRaw ?? 0n;
  const canWithdraw = withdrawable > 0n;
  const share = verified.lpSupply > 0n ? (Number(verified.lpRaw) / Number(verified.lpSupply)) * 100 : 0;

  return (
    <div className="pool-panel">
      <div className="pool-head">
        <div>
          <strong>
            {record.name ? `${record.name} · ` : ""}
            {label} / SOL
          </strong>
          <small className="helper">Raydium CPMM pool</small>
        </div>
        <div className="badges">
          <span className="badge">{CLUSTER === "devnet" ? "Devnet" : "Mainnet"}</span>
          <span className="badge badge-ok">
            ✓ {verified.txStatus === "unavailable" ? "Pool verified" : `Creation ${verified.txStatus}`}
          </span>
        </div>
      </div>

      <dl className="pool-grid">
        {record.tokenDeposited !== undefined && record.solDeposited !== undefined && (
          <>
            <div>
              <dt>Initial token liquidity</dt>
              <dd>{record.tokenDeposited}</dd>
            </div>
            <div>
              <dt>Initial SOL liquidity</dt>
              <dd>{fromRawUnits(BigInt(record.solDeposited), 9)} SOL</dd>
            </div>
          </>
        )}
        <div>
          <dt>Your LP position</dt>
          <dd>
            {fromRawUnits(verified.lpRaw, verified.lpDecimals)}
            <br />
            <small>{hasLp ? `${fmt(share, 4)}% of the pool` : "No LP tokens in this wallet"}</small>
          </dd>
        </div>
      </dl>

      <PoolReserves record={record} symbol={verified.tokenSymbol} />
      <PoolActivity record={record} symbol={verified.tokenSymbol} />
      <TokenStats mint={record.mint} symbol={verified.tokenSymbol} />

      <CopyRow label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
      {record.signature && <CopyRow label="Creation tx" value={record.signature} href={explorerTx(record.signature)} />}
      <VerifyOnChain record={record} />

      {onAdd && (
        <button type="button" className="secondary-button" onClick={onAdd}>
          <span aria-hidden="true">⊕</span> Add Liquidity
        </button>
      )}
      {/* Withdrawable = the associated LP account only. Older verification results carry no split. */}
      <button type="button" className="danger-button" onClick={onRemove} disabled={!canWithdraw}>
        <span aria-hidden="true">⊖</span> Remove Liquidity
      </button>
      {!hasLp && <small className="helper">This wallet holds no LP tokens for this pool, so there's nothing to withdraw.</small>}
      {hasLp && !canWithdraw && (
        <small className="helper">
          Your LP tokens aren't in your associated LP account, so BALNEX can't withdraw them from here. Move them to your associated account first.
        </small>
      )}
      {canWithdraw && otherLp > 0n && (
        <small className="helper">
          {fromRawUnits(otherLp, verified.lpDecimals)} more LP is held in other token accounts and isn't counted as withdrawable here.
        </small>
      )}
    </div>
  );
}
