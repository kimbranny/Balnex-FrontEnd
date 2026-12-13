import { useEffect, useRef, useState } from "react";
import { CLUSTER } from "../config";
import { adoptExistingPool, fetchLockStatus, inspectPoolReadOnly, isPoolAddress, lockEnforced } from "../lib/lifecycleClient";
import { explorerAddress, shorten } from "../lib/utils";

// "Register Existing Pool": put a pool that BALNEX doesn't know about under the shared one-launch lock.
// Flow (nothing happens on page load; every step is a tap):
//   1. choose one of YOUR known pools, or type an address (nothing is preselected)
//   2. "Inspect pool": a read-only look at the chain. Nothing is signed or recorded.
//   3. tick the confirmation, then "Confirm and sign message": the wallet signs ONE authorisation message (never a transaction)
//   4. the server re-reads the pool itself at finalized commitment and registers it only if it independently verifies it.

const liquidityText = (r) => (r.hasLiquidity ? "Liquidity present" : r.drained ? "Pool is drained (no liquidity)" : "No liquidity found");

// Presentational: renders exactly what it is given, so every state can be rendered and tested without a wallet.
export function RegisterPoolView({ open, wallet, choices = [], address = "", phase = "input", inspection = null, lock = null, confirmed = false, message = "", error = "", canSign = true, onOpen, onClose, onAddress, onChoose, onInspect, onConfirmToggle, onRegister }) {
  if (!open) {
    return (
      <div className="register-pool">
        <button type="button" className="secondary-button" onClick={onOpen}>
          Register Existing Pool
        </button>
      </div>
    );
  }
  const busy = phase === "inspecting" || phase === "registering";
  const creatorMatches = inspection?.ok && inspection.evidence.creator === wallet;
  const lockHeld = lock?.locked === true;
  const blocker = !inspection?.ok || phase === "done"
    ? ""
    : !creatorMatches
      ? "This pool was created by a different wallet. Only the creator's wallet can register it."
      : !inspection.hasLiquidity
        ? "This pool holds no liquidity, so there is nothing to protect."
        : lockHeld
          ? `The launch lock is already held (${lock.state}). Finish or remove that launch first.`
          : !canSign
            ? "This wallet can't sign messages."
            : "";
  const canConfirm = Boolean(inspection?.ok) && !blocker && !busy && phase !== "done";
  return (
    <div className="register-pool register-pool-open" aria-live="polite">
      <div className="pools-head">
        <h3>Register Existing Pool</h3>
        <button type="button" className="secondary-button compact" onClick={onClose} disabled={phase === "registering"}>
          Close
        </button>
      </div>
      <p className="helper">
        Use this for a Devnet pool you created that BALNEX doesn't know about. Inspecting is read-only. Registering asks Phantom for a message signature (no transaction, no cost), then BALNEX verifies the pool on-chain itself.
      </p>

      {lock ? (
        <p className="helper">
          Launch lock: <strong>{lock.locked ? `held (${lock.state})` : "free"}</strong>
        </p>
      ) : null}

      {choices.length > 0 ? (
        <div className="register-pool-choices" role="group" aria-label="Your known pools">
          <small className="helper">Your known pools. Tap one to inspect it:</small>
          {choices.map((c) => (
            <button key={c.poolId} type="button" className={address === c.poolId ? "register-choice selected" : "register-choice"} aria-pressed={address === c.poolId} disabled={busy || phase === "done"} onClick={() => onChoose(c.poolId)}>
              <strong>{c.label}</strong>
              <span>{shorten(c.poolId, 6, 6)}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="field">
        <label htmlFor="register-pool-address">Pool address</label>
        <input id="register-pool-address" value={address} placeholder="Paste the pool address" autoComplete="off" spellCheck="false" disabled={busy || phase === "done"} onChange={(e) => onAddress(e.target.value)} />
      </div>
      <button type="button" className="secondary-button" disabled={busy || phase === "done" || !isPoolAddress(address)} onClick={onInspect}>
        {phase === "inspecting" ? "Inspecting…" : "Inspect pool"}
      </button>

      {error ? (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Not registered</strong>
            <p>{error}</p>
          </div>
        </div>
      ) : null}

      {inspection?.ok ? (
        <div className="register-pool-details">
          <dl>
            <dt>Pool address</dt>
            <dd>
              <a href={explorerAddress(inspection.evidence.poolId)} target="_blank" rel="noopener noreferrer">{inspection.evidence.poolId}</a>
            </dd>
            <dt>Token mint</dt>
            <dd>{inspection.evidence.mint}</dd>
            <dt>Creator</dt>
            <dd>
              {inspection.evidence.creator} <em className={creatorMatches ? "register-ok" : "register-bad"}>{creatorMatches ? "✓ your connected wallet" : "✗ not your connected wallet"}</em>
            </dd>
            <dt>LP mint</dt>
            <dd>{inspection.evidence.lpMint}</dd>
            <dt>Liquidity status</dt>
            <dd className={inspection.hasLiquidity ? "register-ok" : "register-bad"}>{liquidityText(inspection)}</dd>
          </dl>
          <small className="helper">
            Read from Devnet{inspection.cached ? `, ${Math.round(inspection.ageMs / 1000)}s ago` : " just now"}. This is a preview only: registering re-reads the pool on-chain and decides for itself.
          </small>
          {blocker ? (
            <div className="notice notice-error" role="alert">
              <div>
                <p>{blocker}</p>
              </div>
            </div>
          ) : phase !== "done" ? (
            <>
              <label className="register-confirm">
                <input type="checkbox" checked={confirmed} disabled={busy} onChange={onConfirmToggle} />
                <span>This is my pool and I want BALNEX to register it. Registering locks new launches until its liquidity is removed.</span>
              </label>
              <button type="button" className="primary" disabled={!canConfirm || !confirmed} onClick={onRegister}>
                {phase === "registering" ? "Waiting for Phantom…" : "Confirm and sign message"}
              </button>
              <small className="helper">Phantom will ask you to sign a short message. It sends no transaction and costs nothing.</small>
            </>
          ) : null}
        </div>
      ) : null}

      {phase === "done" ? (
        <div className="notice" role="status">
          <div>
            <strong>Pool registered</strong>
            <p>{message || "BALNEX verified the pool on-chain and registered it. The launch lock now tracks it."}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// Stateful wrapper. `records` are this wallet's pool records (used only as one-tap choices); `signMessage` is Phantom's.
export default function RegisterPoolPanel({ wallet, signMessage, records = [], notify }) {
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [phase, setPhase] = useState("input");
  const [inspection, setInspection] = useState(null);
  const [lock, setLock] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const run = useRef(0); // a newer action makes older answers irrelevant
  const inFlight = useRef(false); // synchronous guard against a double tap

  // A different wallet: everything shown belongs to the old one.
  useEffect(() => {
    run.current += 1;
    inFlight.current = false;
    setOpen(false);
    setAddress("");
    setPhase("input");
    setInspection(null);
    setConfirmed(false);
    setError("");
    setMessage("");
    setLock(null);
  }, [wallet]);

  if (!wallet || CLUSTER !== "devnet" || !lockEnforced()) return null;

  const choices = records
    .filter((r) => r.poolId && r.owner === wallet && !(r.discovered && r.poolCreator && r.poolCreator !== r.owner))
    .map((r) => ({ poolId: r.poolId, label: r.symbol ? `$${r.symbol}` : shorten(r.mint || r.poolId, 4, 4) }))
    .filter((c, i, all) => all.findIndex((x) => x.poolId === c.poolId) === i);

  const reset = (next) => {
    run.current += 1;
    setInspection(null);
    setConfirmed(false);
    setError("");
    setMessage("");
    setPhase("input");
    if (next !== undefined) setAddress(next);
  };

  const inspect = async (poolId) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const mine = ++run.current;
    setError("");
    setInspection(null);
    setConfirmed(false);
    setPhase("inspecting");
    try {
      const [result, status] = await Promise.all([inspectPoolReadOnly(poolId), fetchLockStatus()]);
      if (mine !== run.current) return;
      setLock(status.ok ? status.view : null);
      if (!result.ok) {
        setError(result.message);
        setPhase("input");
        return;
      }
      setInspection(result);
      setPhase("inspected");
    } finally {
      inFlight.current = false;
    }
  };

  const register = async () => {
    if (inFlight.current || !inspection?.ok || !confirmed) return;
    inFlight.current = true;
    const mine = ++run.current;
    setError("");
    setPhase("registering");
    try {
      const result = await adoptExistingPool({ wallet, poolId: inspection.evidence.poolId, signMessage });
      if (mine !== run.current) return;
      if (!result.ok) {
        setError(result.message);
        setConfirmed(false);
        setPhase("inspected");
        return;
      }
      setMessage("BALNEX verified the pool on-chain and registered it. The launch lock now tracks it until its liquidity is removed.");
      setPhase("done");
      notify?.("Pool registered with the launch lock.", "success");
      const status = await fetchLockStatus();
      if (mine === run.current && status.ok) setLock(status.view);
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <div className="guided-step">
      <RegisterPoolView
        open={open}
        wallet={wallet}
        choices={choices}
        address={address}
        phase={phase}
        inspection={inspection}
        lock={lock}
        confirmed={confirmed}
        message={message}
        error={error}
        canSign={typeof signMessage === "function"}
        onOpen={() => {
          setOpen(true);
          fetchLockStatus().then((s) => s.ok && setLock(s.view));
        }}
        onClose={() => {
          reset("");
          setOpen(false);
        }}
        onAddress={(value) => reset(value)}
        onChoose={(poolId) => {
          setAddress(poolId);
          inspect(poolId);
        }}
        onInspect={() => inspect(address.trim())}
        onConfirmToggle={() => setConfirmed((c) => !c)}
        onRegister={register}
      />
    </div>
  );
}
