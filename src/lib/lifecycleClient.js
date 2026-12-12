// Browser side of the GLOBAL single-token lifecycle lock (server: server/lifecycleLock.js). Devnet only: on any other
// cluster every function here does nothing and reports "not enforced", so Mainnet behaviour is unchanged.
//
// FAILS CLOSED: if the shared lock can't be reached (network down, store not configured, server error) a NEW launch is not
// started. Reports about an existing launch are best effort: the server only ever lags in the LOCKED direction, so a failed
// report can delay an unlock but can never release one.
import { CLUSTER } from "../config";

export const LOCK_ENDPOINT = "/api/lifecycle-lock";
const RESERVATION_KEY = `balnex:lock-reservation:v1:${CLUSTER}`;

const newId = () => {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
};

export const lockEnforced = (cluster = CLUSTER) => cluster === "devnet";

export async function lockRequest(payload, { fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
  let timer;
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetchImpl(LOCK_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cluster: CLUSTER, ...payload }), signal: controller?.signal });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) return { ok: false, reason: body?.error?.code === "not_configured" ? "not_configured" : "unavailable", detail: body?.error?.message || `HTTP ${response.status}` };
    if (!body || typeof body !== "object") return { ok: false, reason: "unavailable", detail: "unreadable answer" };
    return body;
  } catch (err) {
    return { ok: false, reason: "unavailable", detail: String(err?.message || err).slice(0, 120) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchLockStatus({ fetchImpl = globalThis.fetch } = {}) {
  try {
    const response = await fetchImpl(`${LOCK_ENDPOINT}?cluster=${CLUSTER}`, { cache: "no-store" });
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const body = await response.json();
    if (!body.configured) return { ok: false, reason: "not_configured" };
    return { ok: true, view: body.view };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

function remember(id) {
  try {
    if (id) localStorage.setItem(RESERVATION_KEY, id);
    else localStorage.removeItem(RESERVATION_KEY);
  } catch {
    // Only a convenience: the server record is the lock.
  }
}
const remembered = () => {
  try {
    return localStorage.getItem(RESERVATION_KEY) || null;
  } catch {
    return null;
  }
};

export const lockMessage = (result) => {
  if (result?.reason === "locked") {
    const held = result.view?.state || result.state;
    const who = result.holder ? ` (wallet ${String(result.holder).slice(0, 4)}…${String(result.holder).slice(-4)})` : "";
    return `Another token launch is still unresolved${who}, state ${held}. BALNEX allows one active launch at a time; it frees up once that launch's liquidity removal is verified on-chain.`;
  }
  if (result?.reason === "not_configured") return "The shared launch lock isn't set up on this site, so a new launch can't be started safely.";
  return "The shared launch lock couldn't be reached, so a new launch wasn't started. Nothing was created. Check your connection and try again.";
};

// Takes the global lock before token creation. { ok:true, reservationId } or { ok:false, reason, message }.
export async function acquireGlobalLock(wallet, opts) {
  if (!lockEnforced()) return { ok: true, enforced: false };
  const reservationId = newId();
  const res = await lockRequest({ action: "acquire", wallet, reservationId }, opts);
  if (res.ok) {
    remember(reservationId);
    return { ok: true, enforced: true, reservationId, state: res.state };
  }
  return { ok: false, enforced: true, reason: res.reason || "unavailable", message: lockMessage(res), view: res.view || null };
}

// Releases an EMPTY reservation after a token creation that definitely did not start. The server refuses anything else.
export async function releaseReservation(opts) {
  if (!lockEnforced()) return { ok: true };
  const reservationId = remembered();
  if (!reservationId) return { ok: false, reason: "no_reservation" };
  const res = await lockRequest({ action: "release", reservationId }, opts);
  if (res.ok) remember(null);
  return res;
}

// Best-effort report of a lifecycle event (never throws, never blocks the caller).
export function reportLock(action, fields = {}, opts) {
  if (!lockEnforced()) return Promise.resolve({ ok: true, enforced: false });
  return lockRequest({ action, ...fields }, opts).then((res) => {
    if (res?.ok && action === "tokenCreated") remember(null);
    return res;
  });
}

const toBase64 = (bytes) => {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
};

// The signed flow every lifecycle-changing action now needs: ask the server for a single-use challenge covering exactly this
// action and these resources, have the wallet sign that text with signMessage (a message, never a transaction), then send the
// request with the nonce and signature. Fails closed: a declined or failed signature sends nothing.
// `signMessage` is the wallet adapter's (Uint8Array in, Uint8Array or { signature } out). Not wired into the pages yet.
export async function signedLockRequest(action, { wallet, signMessage, ...fields }, opts) {
  if (!lockEnforced()) return { ok: true, enforced: false };
  if (typeof signMessage !== "function" || !wallet) return { ok: false, reason: "wallet_cannot_sign", message: "This wallet can't sign messages, so the launch lock can't be updated." };
  const challenge = await lockRequest({ action: "challenge", forAction: action, wallet, ...fields }, opts);
  if (!challenge.ok || !challenge.message || !challenge.nonce) return { ok: false, reason: challenge.reason || "unavailable", detail: challenge.detail };
  let signature;
  try {
    const out = await signMessage(new TextEncoder().encode(challenge.message));
    signature = toBase64(out?.signature || out);
  } catch {
    return { ok: false, reason: "signature_declined" };
  }
  return lockRequest({ action, wallet, ...fields, nonce: challenge.nonce, proofSignature: signature }, opts);
}
