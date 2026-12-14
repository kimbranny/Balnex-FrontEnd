import { CLUSTER } from "../config";
import { canForgetRecord, isRecoveryRecord } from "../lib/poolRecovery";
import { explorerAddress, explorerTx, fromRawUnits, shorten } from "../lib/utils";
import { useToast } from "./Toast";
import { PoolActivity, PoolReserves, PoolStats, TokenStats } from "./Analytics";
import { useEffect, useRef, useState } from "react";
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

function CopyIcon({ label, value }) {
  const notify = useToast();
  return (
    <button
      type="button"
      className="copy-icon"
      aria-label={`Copy ${label.toLowerCase()}`}
      title={`Copy ${label.toLowerCase()}`}
      onClick={() =>
        navigator.clipboard?.writeText(value).then(
          () => notify(`${label} copied.`, "success"),
          () => notify("Couldn't copy automatically.", "error")
        )
      }
    >
      ⧉
    </button>
  );
}

// Verified pool details. Everything shown here comes from the chain check in lib/pools,
// except the initial deposit amounts, which come from the confirmed creation record.
export default function PoolPanel({ record, verified, onAdd, onRemove, onForget, onRecheck }) {
  const label = record.symbol ? `$${record.symbol}` : shorten(record.mint, 4, 4);
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef(null);
  // On a phone the confirmation opens below the fold: bring it into view so the tap visibly does something.
  useEffect(() => {
    if (confirming) confirmRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [confirming]);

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
    <div className="pool-panel pool-card">
      <div className="pool-head">
        <div className="pool-title">
          <span className="pair-icons" aria-hidden="true">
            <span className="pair-icon pair-sol">◎</span>
            <span className="pair-icon">{(record.symbol || "?").slice(0, 1).toUpperCase()}</span>
          </span>
          <div>
            <strong>SOL–{record.symbol || shorten(record.mint, 4, 4)}</strong>
            <small className="helper pool-address-line">
              <code title={record.poolId}>{shorten(record.poolId, 4, 4)}</code>
              <CopyIcon label="Pool address" value={record.poolId} />
            </small>
          </div>
        </div>
        <div className="badges">
          <span className="badge">{CLUSTER === "devnet" ? "Devnet" : "Mainnet"}</span>
          <span className="badge badge-ok">
            ✓ {verified.txStatus === "unavailable" ? "Pool verified" : `Creation ${verified.txStatus}`}
          </span>
        </div>
      </div>

      <div className="pool-actions">
        {onAdd && (
          <button type="button" className="pill-button" onClick={onAdd}>
            <span aria-hidden="true">⊕</span> Add Liquidity
          </button>
        )}
        <a className="pill-button pill-link" href={explorerAddress(record.poolId)} target="_blank" rel="noopener noreferrer">
          View on Explorer ↗
        </a>
        {/* Withdrawable = the associated LP account only. Older verification results carry no split. */}
        <button
          type="button"
          className="remove-circle"
          onClick={() => setConfirming(true)}
          disabled={!canWithdraw}
          aria-label="Remove Liquidity"
          title="Remove Liquidity"
        >
          <span aria-hidden="true">−</span>
        </button>
      </div>

      {confirming && (
        <div className="confirm-remove" ref={confirmRef} role="alertdialog" aria-labelledby={`confirm-${record.poolId}`}>
          <strong id={`confirm-${record.poolId}`}>Remove liquidity from SOL–{record.symbol || shorten(record.mint, 4, 4)}?</strong>
          <p className="helper">
            Nothing is sent yet. Next you choose how much to withdraw and review the full transaction before your wallet opens. Liquidity only counts as removed once it is verified on-chain.
          </p>
          <div className="button-row">
            <button type="button" className="secondary-button compact" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="danger-button compact"
              onClick={() => {
                setConfirming(false);
                onRemove();
              }}
            >
              Continue to remove liquidity
            </button>
          </div>
        </div>
      )}

      <PoolStats record={record} symbol={verified.tokenSymbol} />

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

      <details className="pool-more">
        <summary>Reserves, activity and verification</summary>
        <PoolReserves record={record} symbol={verified.tokenSymbol} />
        <PoolActivity record={record} symbol={verified.tokenSymbol} />
        <TokenStats mint={record.mint} symbol={verified.tokenSymbol} />
        <CopyRow label="Pool address" value={record.poolId} href={explorerAddress(record.poolId)} />
        {record.signature && <CopyRow label="Creation tx" value={record.signature} href={explorerTx(record.signature)} />}
        <VerifyOnChain record={record} />
      </details>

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
