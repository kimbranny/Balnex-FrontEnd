import { useConnection } from "@solana/wallet-adapter-react";
import { useState } from "react";
import { CLUSTER } from "../config";
import { getLaunches } from "../lib/launch";
import { auditPool } from "../lib/lifecycleAudit";
import { loadRawPoolRecords } from "../lib/pools";
import { getRemoveAttempts } from "../lib/removeLiquidity";
import { explorerAddress, explorerTx, fromRawUnits, shorten } from "../lib/utils";
import Diagnostics from "./Diagnostics";

const LABELS = {
  verified: "Verified on-chain",
  mismatch: "MISMATCH: records disagree with the chain",
  problem: "A recorded transaction failed on-chain",
  unavailable: "Verification unavailable (couldn't read everything)",
};
const plain = (value) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const sol = (lamports) => (lamports === null || lamports === undefined ? "unknown" : `${fromRawUnits(lamports, 9)} SOL`);

// Read-only: reads the chain, shows what it found. It signs nothing, sends nothing and never edits or deletes a record.
export default function VerifyOnChain({ record }) {
  const { connection } = useConnection();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  if (CLUSTER !== "devnet") return null; // Only checked against Devnet so far.

  async function run() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const sdk = await import("@raydium-io/raydium-sdk-v2");
      const programId = sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM.toBase58();
      const launch = getLaunches(record.owner).find((l) => l.mint === record.mint) || null;
      const attempts = getRemoveAttempts(record.owner).filter((a) => a.poolId === record.poolId);
      setResult(
        await auditPool({
          connection,
          record,
          programId,
          siblings: { poolRecords: loadRawPoolRecords(), launch },
          removalSignatures: [record.removalSignature, launch?.removalSignature, ...attempts.map((a) => a.signature)],
        })
      );
    } catch (err) {
      setResult(null);
      setError(`Verification unavailable: ${err?.message || err}`);
    } finally {
      setBusy(false);
    }
  }

  const r = result;
  const decimals = r?.pool ? (r.pool.mintA === record.mint ? r.pool.decimalsA : r.pool.decimalsB) : null;
  const tok = (raw) => (raw === null || raw === undefined ? "unknown" : decimals === null ? `${raw} (raw units)` : fromRawUnits(raw, decimals));
  const problems = r?.checks?.filter((c) => c.result === "fail") || [];
  const unknowns = r?.checks?.filter((c) => c.result === "unknown" && c.id !== "creator") || [];
  const removal = r?.removals?.find((x) => x.status === "success" && x.amounts);

  return (
    <div className="verify-onchain">
      <button type="button" className="text-button" onClick={run} disabled={busy}>
        {busy ? "Reading the chain…" : "Verify on-chain"}
      </button>
      <small className="helper"> Read-only: sends nothing, signs nothing, changes no records.</small>
      {error && <p className="helper" role="alert">{error}</p>}
      {r && (
        <div role="status">
          <p>
            <strong>{LABELS[r.status]}</strong>
            <br />
            <small>Checked {new Date(r.checkedAt).toLocaleString()}</small>
          </p>
          {problems.length > 0 && (
            <ul className="helper">
              {problems.map((c) => (
                <li key={c.id}>
                  <strong>{c.label}.</strong> {c.detail}
                </li>
              ))}
            </ul>
          )}
          {unknowns.length > 0 && (
            <ul className="helper">
              {unknowns.map((c) => (
                <li key={c.id}>Not confirmed: {c.label}. {c.detail}</li>
              ))}
            </ul>
          )}
          <dl className="pool-stats">
            <div>
              <dt>Pool address</dt>
              <dd>
                <a href={explorerAddress(record.poolId)} target="_blank" rel="noopener noreferrer">{shorten(record.poolId, 6, 6)} ↗</a>
              </dd>
            </div>
            <div>
              <dt>LP mint (derived by Raydium for this pool)</dt>
              <dd>{r.derived ? shorten(r.derived.lpMint, 6, 6) : "unavailable"}</dd>
            </div>
            <div>
              <dt>Creation transaction</dt>
              <dd>
                {record.signature ? <a href={explorerTx(record.signature)} target="_blank" rel="noopener noreferrer">{shorten(record.signature, 6, 6)} ↗</a> : "none recorded"}
                <br />
                <small>{r.creation?.status === "success" ? (r.creation.pool === record.poolId ? "succeeded, created this pool" : "succeeded, but for another pool") : "not confirmed"}</small>
              </dd>
            </div>
            <div>
              <dt>Removal transaction</dt>
              <dd>
                {r.removals?.length ? r.removals.map((x) => (
                  <span key={x.signature}>
                    <a href={explorerTx(x.signature)} target="_blank" rel="noopener noreferrer">{shorten(x.signature, 6, 6)} ↗</a> {x.status === "success" ? "succeeded" : x.status === "failed" ? "FAILED" : x.status === "not_found" ? "not found" : "not confirmed"}
                    <br />
                  </span>
                )) : "none recorded"}
              </dd>
            </div>
            {removal && (
              <>
                <div>
                  <dt>LP tokens burned</dt>
                  <dd>{fromRawUnits(removal.amounts.lpBurnedRaw, r.pool?.lpDecimals ?? 9)}</dd>
                </div>
                <div>
                  <dt>SOL returned from the pool</dt>
                  <dd>
                    {sol(removal.amounts.solReturnedLamports)}
                    <br />
                    <small>Network fee {sol(removal.amounts.feeLamports)}; rent/other {sol(removal.amounts.rentAndOtherLamports)} (not liquidity)</small>
                  </dd>
                </div>
                <div>
                  <dt>Tokens returned from the pool</dt>
                  <dd>{tok(removal.amounts.tokenReturnedRaw)}</dd>
                </div>
              </>
            )}
          </dl>
          <Diagnostics data={plain(r)} />
        </div>
      )}
    </div>
  );
}
