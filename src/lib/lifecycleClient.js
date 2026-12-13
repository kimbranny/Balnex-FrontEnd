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
    if (!response.ok) {
      const code = body?.error?.code;
      const reason = code === "not_configured" ? "not_configured" : code === "rate_limited" || response.status === 429 ? "rate_limited" : "unavailable";
      const header = Number(response.headers?.get?.("Retry-After"));
      return { ok: false, reason, detail: body?.error?.message || `HTTP ${response.status}`, ...(reason === "rate_limited" ? { retryAfterSec: Number.isFinite(header) && header > 0 ? header : 60 } : {}) };
    }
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

// What every signed action is bound to (must equal BINDINGS in server/lifecycleLock.js; a test compares them). Anything else a
// caller passes is dropped before it is sent or signed.
export const ACTION_FIELDS = {
  acquire: { need: ["reservationId"], opt: [] },
  release: { need: ["reservationId"], opt: [] },
  tokenCreated: { need: ["mint"], opt: ["signature"] },
  abandon: { need: ["mint"], opt: [] },
  poolPending: { need: ["mint", "poolId", "signature", "lastValidBlockHeight"], opt: [] },
  poolRunning: { need: ["mint", "poolId"], opt: [] },
  addPending: { need: ["mint", "signature", "lastValidBlockHeight"], opt: [] },
  removalPending: { need: ["mint", "signature", "lastValidBlockHeight"], opt: [] },
  removalVerified: { need: ["mint", "signature"], opt: ["lastValidBlockHeight"] },
  interrupted: { need: ["mint"], opt: [] },
  adoptExisting: { need: ["poolId"], opt: [] },
};
export const isSignedAction = (action) => Object.prototype.hasOwnProperty.call(ACTION_FIELDS, action);
const PENDING_ACTIONS = ["poolPending", "addPending", "removalPending"];
const EXPIRY_SLACK_BLOCKS = 150; // a blockhash lives 150 blocks

const pickFields = (action, fields = {}) => {
  const spec = ACTION_FIELDS[action];
  const out = {};
  for (const f of [...spec.need, ...spec.opt]) if (fields[f] !== undefined && fields[f] !== null && fields[f] !== "") out[f] = fields[f];
  return out;
};

export const lockMessage = (result) => {
  switch (result?.reason) {
    case "locked": {
      const held = result.view?.state || result.state;
      const who = result.holder ? ` (wallet ${String(result.holder).slice(0, 4)}…${String(result.holder).slice(-4)})` : "";
      return `Another token launch is still unresolved${who}, state ${held}. BALNEX allows one active launch at a time; it frees up once that launch's liquidity removal is verified on-chain.`;
    }
    case "not_configured":
      return "The shared launch lock isn't set up on this site, so a new launch can't be started safely.";
    case "signature_declined":
      return "You declined the signature request, so the launch lock wasn't updated. It only proves you control this wallet: it sends no transaction and costs nothing.";
    case "wallet_cannot_sign":
      return "This wallet can't sign messages, so the launch lock can't be updated. Use Phantom.";
    case "wrong_wallet":
      return "The connected wallet isn't the wallet this launch belongs to, so the launch lock wasn't updated.";
    case "rate_limited":
      return `Too many launch-lock requests. Wait about ${Math.max(1, Math.ceil(Number(result.retryAfterSec) || 60))} seconds and try again.`;
    case "challenge_invalid":
    case "bad_signature":
      return "The signature request expired or was already used. Authorise again.";
    case "missing_expiry":
      return "The transaction's expiry height couldn't be determined, so the launch lock wasn't updated.";
    case "challenge_mismatch":
      return "The lock service asked for a signature on text that doesn't match this action, so it was NOT signed.";
    default:
      return "The shared launch lock couldn't be reached, so a new launch wasn't started. Nothing was created. Check your connection and try again.";
  }
};

// ---- the wallet that authorises lock updates (set by the app; never holds a key) ----
let signer = null; // { wallet, signMessage, readBlockHeight }
export function setLifecycleSigner(next) {
  const changed = (signer?.wallet || null) !== (next?.wallet || null);
  signer = next && next.wallet ? { wallet: next.wallet, signMessage: next.signMessage, readBlockHeight: next.readBlockHeight } : null;
  if (changed) emit();
}
export const getLifecycleSigner = () => signer;

const toBase64 = (bytes) => {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
};

// The text the wallet is about to sign must be exactly an authorisation for THIS action, wallet and resources, and must say it
// sends no transaction. A service that asks for anything else is refused before the wallet is ever opened.
export function challengeMatches(message, action, wallet, fields) {
  if (typeof message !== "string" || message.length > 1500) return false;
  const lines = message.split("\n");
  if (lines[0] !== `BALNEX launch lock: authorise ${action}`) return false;
  if (!lines.includes(`Cluster: ${CLUSTER}`) || !lines.includes(`Action: ${action}`) || !lines.includes(`Wallet: ${wallet}`)) return false;
  if (!lines.includes("This only proves you control this wallet. It sends no transaction and costs nothing.")) return false;
  const spec = ACTION_FIELDS[action];
  for (const f of [...spec.need, ...spec.opt]) {
    const v = fields[f];
    if (v === undefined || v === null || v === "") {
      if (spec.opt.includes(f) && !lines.some((l) => l.startsWith(`${f}: `) && l !== `${f}: none`)) continue;
      if (spec.need.includes(f)) return false;
      continue;
    }
    if (!lines.includes(`${f}: ${v}`)) return false;
  }
  return true;
}

// The signed flow every lifecycle-changing action needs: ask the server for a single-use challenge covering exactly this
// action and these resources, have the wallet sign that text with signMessage (a MESSAGE, never a transaction), then send the
// request with the nonce and signature. Fails closed: a declined or failed signature sends nothing.
// `signMessage` is the wallet adapter's (Uint8Array in, Uint8Array or { signature } out).
export async function signedLockRequest(action, { wallet, signMessage, ...rest }, opts) {
  if (!lockEnforced()) return { ok: true, enforced: false };
  if (!isSignedAction(action)) return { ok: false, reason: "bad_request", detail: "not a signed action" };
  if (typeof signMessage !== "function" || !wallet) return { ok: false, reason: "wallet_cannot_sign" };
  const fields = pickFields(action, rest);
  const challenge = await lockRequest({ action: "challenge", forAction: action, wallet, ...fields }, opts);
  if (!challenge.ok || !challenge.message || !challenge.nonce) return { ok: false, reason: challenge.reason || "unavailable", detail: challenge.detail, ...(challenge.retryAfterSec ? { retryAfterSec: challenge.retryAfterSec } : {}) };
  if (!challengeMatches(challenge.message, action, wallet, fields)) return { ok: false, reason: "challenge_mismatch" };
  let signature;
  try {
    const out = await signMessage(new TextEncoder().encode(challenge.message));
    const bytes = out?.signature || out;
    if (!bytes || bytes.length !== 64) return { ok: false, reason: "signature_declined", detail: "wallet returned no valid signature" };
    signature = toBase64(bytes);
  } catch {
    return { ok: false, reason: "signature_declined" };
  }
  return lockRequest({ action, wallet, ...fields, nonce: challenge.nonce, proofSignature: signature }, opts);
}

// Takes the global lock before token creation. { ok:true, reservationId } or { ok:false, reason, message }.
// The person just pressed "Create", so asking their wallet for a message signature here is expected.
export async function acquireGlobalLock(wallet, opts = {}) {
  if (!lockEnforced()) return { ok: true, enforced: false };
  const sig = opts.signMessage || (signer && signer.wallet === wallet ? signer.signMessage : null);
  if (!sig) return { ok: false, enforced: true, reason: "wallet_cannot_sign", message: lockMessage({ reason: "wallet_cannot_sign" }) };
  const reservationId = newId();
  state.declined = false; // an explicit action: prompting is allowed again
  const res = await signedLockRequest("acquire", { wallet, signMessage: sig, reservationId }, opts);
  if (res.ok) {
    remember(reservationId);
    return { ok: true, enforced: true, reservationId, state: res.state };
  }
  return { ok: false, enforced: true, reason: res.reason || "unavailable", message: lockMessage(res), view: res.view || null };
}

// Releases an EMPTY reservation after a token creation that definitely did not start. The server refuses anything else.
// If the signature is declined the reservation simply expires on its own (10 minutes); nothing is retried or queued.
export async function releaseReservation(opts = {}) {
  if (!lockEnforced()) return { ok: true };
  const reservationId = remembered();
  if (!reservationId) return { ok: false, reason: "no_reservation" };
  const sig = opts.signMessage || signer?.signMessage;
  const wallet = opts.wallet || signer?.wallet;
  if (!sig || !wallet) return { ok: false, reason: "wallet_cannot_sign" };
  const res = await signedLockRequest("release", { wallet, signMessage: sig, reservationId }, opts);
  if (res.ok) remember(null);
  return res;
}

// ---- reports about an existing launch: queued, signed one at a time, never blocking the caller ----
// A transaction is NEVER delayed by these: they run after the record that matters is saved. If the wallet declines, the network
// is down, a challenge expired or a rate limit is hit, the report stays queued (saved in this browser) and the lock simply stays
// where it was, which is the SAFE direction: the server only ever lags in the locked direction. The person can authorise the
// waiting updates with one tap (authoriseWaiting), which is a user gesture, so nothing re-prompts by itself after a decline.
const QUEUE_KEY = `balnex:lock-auth-queue:v1:${CLUSTER}`;
const RETRYABLE = ["signature_declined", "rate_limited", "unavailable", "not_configured", "wallet_cannot_sign", "challenge_invalid", "bad_signature", "challenge_mismatch", "contended", "chain_unavailable", "store_unavailable"];
const state = { running: false, declined: false, blocked: null, issues: [], waiters: new Map() };
const listeners = new Set();
let view = { waiting: [], blocked: null, issues: [], working: false };

const loadQueue = () => {
  try {
    const list = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    return Array.isArray(list) ? list.filter((i) => i && isSignedAction(i.action) && i.wallet && i.fields) : [];
  } catch {
    return [];
  }
};
const saveQueue = (list) => {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(list));
  } catch {
    // Only a convenience: the lock is server-side.
  }
};
function emit() {
  view = { waiting: loadQueue().map(({ id, action, wallet, createdAt, lastReason }) => ({ id, action, wallet, createdAt, lastReason })), blocked: state.blocked, issues: [...state.issues], working: state.running };
  for (const fn of listeners) {
    try {
      fn(view);
    } catch {
      // A broken listener must not stop the queue.
    }
  }
}
export const getLockAuthView = () => view;
export function subscribeLockAuth(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function dismissLockIssues() {
  state.issues = [];
  emit();
}
const keyOf = (a, f) => [a, f.mint || "", f.poolId || "", f.signature || "", f.reservationId || ""].join("|");

async function resolveExpiry(action, fields) {
  if (!PENDING_ACTIONS.includes(action) && !(action === "removalVerified" && fields.lastValidBlockHeight !== undefined)) return fields;
  const given = Number(fields.lastValidBlockHeight);
  if (Number.isSafeInteger(given) && given > 0) return { ...fields, lastValidBlockHeight: given };
  if (action === "removalVerified") return { ...fields, lastValidBlockHeight: undefined };
  // The transaction object didn't carry its expiry. A height read NOW plus a blockhash's whole life can never be LOWER than
  // the real one (the blockhash was fetched at or before now), so this can only make the lock wait longer, never unlock early.
  try {
    const height = await signer?.readBlockHeight?.();
    if (Number.isSafeInteger(height) && height > 0) return { ...fields, lastValidBlockHeight: height + EXPIRY_SLACK_BLOCKS };
  } catch {
    // Falls through to the refusal below.
  }
  return null;
}

async function runOne(item, opts) {
  if (!signer || signer.wallet !== item.wallet) return { ok: false, reason: "wrong_wallet", hold: true };
  const base = await resolveExpiry(item.action, pickFields(item.action, item.fields));
  if (!base) return { ok: false, reason: "missing_expiry" };
  // removalVerified without an expiry is only valid once the pending record was accepted; the server decides.
  const res = await signedLockRequest(item.action, { wallet: item.wallet, signMessage: signer.signMessage, ...base }, opts);
  return res;
}

async function pump(opts, { gesture = false } = {}) {
  if (state.running) return;
  if (gesture) {
    state.declined = false;
    state.blocked = null;
  }
  state.running = true;
  emit();
  try {
    for (;;) {
      if (state.declined || (state.blocked && state.blocked.until && Date.now() < state.blocked.until)) break;
      const item = loadQueue().find((i) => signer && i.wallet === signer.wallet && !i.skip);
      if (!item) break;
      const res = await runOne(item, opts);
      const waiter = state.waiters.get(item.id);
      if (res.ok) {
        if (item.action === "tokenCreated") remember(null);
        saveQueue(loadQueue().filter((i) => i.id !== item.id));
        state.blocked = null;
        waiter?.(res);
        state.waiters.delete(item.id);
        emit();
        continue;
      }
      if (res.hold || RETRYABLE.includes(res.reason)) {
        saveQueue(loadQueue().map((i) => (i.id === item.id ? { ...i, lastReason: res.reason, tries: (i.tries || 0) + 1 } : i)));
        state.blocked = { reason: res.reason, message: lockMessage(res), until: res.reason === "rate_limited" ? Date.now() + (Number(res.retryAfterSec) || 60) * 1000 : 0 };
        if (res.reason === "signature_declined" || res.reason === "wallet_cannot_sign") state.declined = true;
        if (res.reason === "wrong_wallet") state.blocked = null;
        waiter?.(res);
        state.waiters.delete(item.id);
        emit();
        if (res.reason === "wrong_wallet") {
          // Belongs to another wallet: leave it for that wallet and look at the next item.
          saveQueue(loadQueue().map((i) => (i.id === item.id ? { ...i, skip: true } : i)));
          continue;
        }
        break;
      }
      // The server understood and refused (illegal transition, another wallet's launch, pool not verified...). Retrying can't help;
      // drop it and tell the person once. The lock was not changed, which is the safe direction.
      saveQueue(loadQueue().filter((i) => i.id !== item.id));
      state.issues = [...state.issues.slice(-4), { action: item.action, reason: res.reason, message: res.reason === "missing_expiry" ? lockMessage(res) : `The launch lock didn't accept the "${item.action}" update (${res.reason}). The lock was left as it was.` }];
      waiter?.(res);
      state.waiters.delete(item.id);
      emit();
    }
  } finally {
    state.running = false;
    saveQueue(loadQueue().map(({ skip, ...i }) => i));
    // Anything still waiting stays queued (and saved); its caller just learns that it hasn't been recorded yet.
    for (const [id, resolve] of state.waiters) resolve({ ok: false, reason: state.blocked?.reason || (signer ? "queued" : "wallet_cannot_sign"), queued: true, id });
    state.waiters.clear();
    emit();
  }
}

// Queues one lifecycle report. Resolves with the outcome (never rejects, never throws). `reconcile` is not signed: it carries no
// caller evidence and only applies what the chain proves about records that were already authorised.
export function reportLock(action, fields = {}, opts) {
  if (!lockEnforced()) return Promise.resolve({ ok: true, enforced: false });
  if (!isSignedAction(action)) return lockRequest({ action, ...fields }, opts).catch(() => ({ ok: false, reason: "unavailable" }));
  const wallet = fields.wallet;
  if (!wallet) return Promise.resolve({ ok: false, reason: "bad_request" });
  const kept = pickFields(action, fields);
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const key = keyOf(action, kept);
  const list = loadQueue().filter((i) => keyOf(i.action, i.fields) !== key || i.wallet !== wallet);
  saveQueue([...list, { id, action, wallet, fields: kept, createdAt: Date.now(), tries: 0 }]);
  return new Promise((resolve) => {
    state.waiters.set(id, resolve);
    emit();
    // After a decline nothing prompts by itself again: the person authorises the waiting updates with one tap.
    if (state.declined || (state.blocked?.until && Date.now() < state.blocked.until)) {
      state.waiters.delete(id);
      resolve({ ok: false, reason: state.blocked?.reason || "signature_declined", queued: true });
      return;
    }
    pump(opts).catch(() => resolve({ ok: false, reason: "unavailable", queued: true }));
  });
}

// A user gesture (button): try the waiting updates now.
export function authoriseWaiting(opts) {
  return pump(opts, { gesture: true });
}

export function resetLockAuthForTests() {
  state.running = false;
  state.declined = false;
  state.blocked = null;
  state.issues = [];
  state.waiters.clear();
  signer = null;
  saveQueue([]);
  view = { waiting: [], blocked: null, issues: [], working: false };
}
