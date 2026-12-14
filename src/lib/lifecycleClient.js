// Browser side of the GLOBAL single-token lifecycle lock (server: server/lifecycleLock.js). Devnet only: on any other
// cluster every function here does nothing and reports "not enforced", so Mainnet behaviour is unchanged.
//
// FAILS CLOSED: if the shared lock can't be reached (network down, store not configured, server error) a NEW launch is not
// started. Reports about an existing launch are best effort: the server only ever lags in the LOCKED direction, so a failed
// report can delay an unlock but can never release one.
import { CLUSTER } from "../config";
import { isTxActive, onTxIdle } from "./txActivity";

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
let signer = null; // { wallet, signMessage, readBlockHeight, isFinalized }
export function setLifecycleSigner(next) {
  const changed = (signer?.wallet || null) !== (next?.wallet || null);
  signer = next && next.wallet ? { wallet: next.wallet, signMessage: next.signMessage, readBlockHeight: next.readBlockHeight, isFinalized: next.isFinalized } : null;
  if (changed) {
    emit();
    if (signer) scheduleRetry();
  }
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
// A transaction is NEVER delayed by these. They run after the record that matters is saved, never while a wallet transaction is
// being signed, sent or confirmed, and never in two tabs at once. If the wallet declines, the network is down, a challenge expired,
// a rate limit is hit or the chain hasn't finalized yet, the report stays queued (saved in this browser, or in memory when the
// browser refuses storage) and the lock simply stays where it was, which is the SAFE direction: the server only ever lags in the
// LOCKED direction. After a decline nothing prompts again by itself; the person taps "Authorise now" (a user gesture).
const QUEUE_KEY = `balnex:lock-auth-queue:v1:${CLUSTER}`;
const LEASE_KEY = `balnex:lock-auth-lease:v1:${CLUSTER}`;
const RETRYABLE = ["signature_declined", "rate_limited", "unavailable", "not_configured", "wallet_cannot_sign", "challenge_invalid", "bad_signature", "challenge_mismatch", "contended", "chain_unavailable", "store_unavailable"];
const PENDING_SERVER_STATES = ["POOL_PENDING", "ADD_LIQUIDITY_PENDING", "REMOVAL_PENDING", "RECOVERY_REQUIRED"];
// Tunables (tests shorten them).
export const lockAuthConfig = { finalizeRetryMs: 15000, finalizeMaxTries: 60, idleDelayMs: 2000, leaseTtlMs: 120000, leaseConfirmMs: 30 };
const tabId = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const state = { running: false, declined: false, blocked: null, issues: [], notes: [], waiters: new Map(), memQueue: [], forceMem: false, storageOk: true, retryTimer: null, idleTimer: null, lastOpts: undefined };
const listeners = new Set();
let view = { waiting: [], blocked: null, issues: [], notes: [], working: false, storageOk: true, txActive: false };

// Pool reports need a launch that the shared lock already holds for this wallet and mint (token created or later).
const NEEDS_LAUNCH = ["poolPending", "poolRunning"];
const NO_LAUNCH_NOTE = "No launch lock update was sent: the shared lock has no active launch for this token and wallet, so there is nothing to update and the lock was left as it was. If this pool was created earlier, use Register Existing Pool to have it verified and recorded.";
export const launchMatches = (v, wallet, mint) => Boolean(v && v.locked && v.wallet === wallet && v.mint && v.mint === mint && !["UNLOCKED", "RESOLVED", "TOKEN_RESERVED"].includes(v.state));
let gateChain = Promise.resolve();
const addNote = (action, message) => {
  state.notes = [...state.notes.filter((n) => n.message !== message).slice(-2), { action, message }];
  emit();
};

const cleanItem = (i) => i && isSignedAction(i.action) && i.wallet && i.fields && typeof i.id === "string";
// Storage first (so other tabs and reloads see the queue); if the browser refuses it, an in-memory copy keeps every update.
function loadQueue() {
  if (state.forceMem) return state.memQueue;
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    const clean = Array.isArray(list) ? list.filter(cleanItem) : [];
    state.memQueue = clean;
    state.storageOk = true;
    return clean;
  } catch {
    state.storageOk = false;
    return state.memQueue;
  }
}
function saveQueue(list) {
  state.memQueue = list;
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(list));
    state.forceMem = false;
    state.storageOk = true;
  } catch {
    // The memory copy is now the truth until storage accepts a write again; reads must not overwrite it with stale storage.
    state.forceMem = true;
    state.storageOk = false;
  }
}
// Every change re-reads the queue right before writing it (one synchronous step), so a change made by another tab is not undone.
const mutate = (fn) => {
  const next = fn(loadQueue());
  saveQueue(next);
  return next;
};
const keyOf = (a, f) => [a, f.mint || "", f.poolId || "", f.signature || "", f.reservationId || ""].join("|");
const mintKey = (i) => `${i.wallet}|${i.fields?.mint || ""}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emit() {
  const now = Date.now();
  view = {
    waiting: loadQueue().map(({ id, action, wallet, createdAt, lastReason, waitUntil, holdForUser }) => ({ id, action, wallet, createdAt, lastReason, finalizing: Boolean(waitUntil && lastReason === "awaiting_finalization"), remains: Boolean(holdForUser), waitUntil: waitUntil || 0, due: !waitUntil || waitUntil <= now })),
    blocked: state.blocked,
    issues: [...state.issues],
    notes: [...state.notes],
    working: state.running,
    storageOk: state.storageOk,
    txActive: isTxActive(),
  };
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
  state.notes = [];
  emit();
}

// ---- one tab at a time (a lease in shared storage; it expires, so a closed tab can't block the others) ----
const readLease = () => {
  try {
    return JSON.parse(localStorage.getItem(LEASE_KEY) || "null");
  } catch {
    return undefined; // storage unusable: there is nothing shared to coordinate on
  }
};
const writeLease = () => {
  try {
    localStorage.setItem(LEASE_KEY, JSON.stringify({ owner: tabId, until: Date.now() + lockAuthConfig.leaseTtlMs }));
    return true;
  } catch {
    return false;
  }
};
async function takeLease() {
  const cur = readLease();
  if (cur === undefined) return true;
  if (cur && cur.owner !== tabId && cur.until > Date.now()) return false;
  if (!writeLease()) return true;
  await sleep(lockAuthConfig.leaseConfirmMs); // two tabs may write at once: the one still named afterwards owns it
  const again = readLease();
  return again === undefined || (again && again.owner === tabId);
}
const dropLease = () => {
  try {
    const cur = JSON.parse(localStorage.getItem(LEASE_KEY) || "null");
    if (cur?.owner === tabId) localStorage.removeItem(LEASE_KEY);
  } catch {
    // Nothing shared to release.
  }
};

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
  if (!signer || signer.wallet !== item.wallet) return { ok: false, reason: "wrong_wallet" };
  // A withdrawal is only worth asking the server about once it is FINALIZED; until then don't open the wallet at all.
  if (item.action === "removalVerified" && typeof signer.isFinalized === "function" && item.fields.signature) {
    let finalized = null;
    try {
      finalized = await signer.isFinalized(item.fields.signature);
    } catch {
      finalized = null; // unknown: let the server decide
    }
    if (finalized === false) return { ok: false, reason: "awaiting_finalization", gate: true };
  }
  const base = await resolveExpiry(item.action, pickFields(item.action, item.fields));
  if (!base) return { ok: false, reason: "missing_expiry" };
  return signedLockRequest(item.action, { wallet: item.wallet, signMessage: signer.signMessage, ...base }, opts);
}

// The next item that may run now: in queue order; an item that is waiting (finalization, or for the person) holds back later items
// for the SAME mint so order is never inverted; other wallets' items never block this wallet's.
function nextRunnable(list) {
  const held = new Set();
  const now = Date.now();
  for (const item of list) {
    if (!signer || item.wallet !== signer.wallet) continue;
    const k = mintKey(item);
    if (held.has(k)) continue;
    if (item.holdForUser || (item.waitUntil && item.waitUntil > now)) {
      held.add(k);
      continue;
    }
    return item;
  }
  return null;
}

const settleWaiters = (res, only) => {
  for (const [id, fns] of [...state.waiters]) {
    if (only && !only.includes(id)) continue;
    for (const fn of fns) fn(res);
    state.waiters.delete(id);
  }
};

async function pump(opts, { gesture = false } = {}) {
  if (state.running) return;
  if (opts) state.lastOpts = opts;
  const useOpts = opts || state.lastOpts;
  if (gesture) {
    state.declined = false;
    state.blocked = null;
    mutate((list) => list.map((i) => (i.holdForUser || i.waitUntil ? { ...i, holdForUser: false, waitUntil: 0, waitTries: 0 } : i)));
  }
  state.running = true;
  emit();
  try {
    if (isTxActive()) return; // a wallet transaction is being signed, sent or confirmed: no other prompt may open
    if (!nextRunnable(loadQueue())) return;
    if (!(await takeLease())) {
      settleWaiters({ ok: false, reason: "other_tab", queued: true });
      return; // another tab is working through the queue; it keeps everything in order
    }
    for (;;) {
      if (isTxActive()) break;
      if (state.declined || (state.blocked?.until && Date.now() < state.blocked.until)) break;
      const item = nextRunnable(loadQueue());
      if (!item) break;
      writeLease();
      const res = await runOne(item, useOpts);
      if (res.ok) {
        if (item.action === "tokenCreated") remember(null);
        mutate((list) => list.filter((i) => i.id !== item.id));
        state.blocked = null;
        settleWaiters(res, [item.id]);
        emit();
        continue;
      }
      if (res.reason === "awaiting_finalization") {
        // Landed but not final yet: NOT a refusal. Keep the evidence, don't prompt, and look again shortly.
        mutate((list) => list.map((i) => (i.id === item.id ? { ...i, lastReason: res.reason, waitUntil: Date.now() + lockAuthConfig.finalizeRetryMs, waitTries: (i.waitTries || 0) + (res.gate ? 0 : 1) } : i)));
        settleWaiters({ ok: false, reason: res.reason, queued: true }, [item.id]);
        emit();
        continue;
      }
      if (String(res.reason).startsWith("liquidity_remains")) {
        // Other holders' liquidity is still in the pool: the launch correctly stays locked. Keep the evidence; the person can try again.
        mutate((list) => list.map((i) => (i.id === item.id ? { ...i, lastReason: res.reason, holdForUser: true } : i)));
        state.blocked = { reason: res.reason, message: "Other people's liquidity is still in your pool. Your launch stays locked until the whole pool is drained.", until: 0 };
        settleWaiters({ ok: false, reason: res.reason, queued: true }, [item.id]);
        emit();
        continue;
      }
      if (RETRYABLE.includes(res.reason)) {
        mutate((list) => list.map((i) => (i.id === item.id ? { ...i, lastReason: res.reason, tries: (i.tries || 0) + 1 } : i)));
        state.blocked = { reason: res.reason, message: lockMessage(res), until: res.reason === "rate_limited" ? Date.now() + (Number(res.retryAfterSec) || 60) * 1000 : 0 };
        if (res.reason === "signature_declined" || res.reason === "wallet_cannot_sign") state.declined = true;
        settleWaiters(res, [item.id]);
        emit();
        break;
      }
      // The server understood and refused (illegal transition, another wallet's launch, ...). Retrying can't help: drop it and tell
      // the person once. The lock was not changed, which is the safe direction. (Local recovery records are never touched here.)
      mutate((list) => list.filter((i) => i.id !== item.id));
      if (res.reason === "no_active_launch" && NEEDS_LAUNCH.includes(item.action)) {
        // Not an error in the person's pool: the shared lock simply has no launch for it. Say so once, plainly; the lock is unchanged.
        addNote(item.action, NO_LAUNCH_NOTE);
        settleWaiters(res, [item.id]);
        emit();
        continue;
      }
      state.issues = [...state.issues.slice(-4), { action: item.action, reason: res.reason, message: res.reason === "missing_expiry" ? lockMessage(res) : `The launch lock didn't accept the "${item.action}" update (${res.reason}). The lock was left as it was.` }];
      settleWaiters(res, [item.id]);
      emit();
    }
  } finally {
    state.running = false;
    dropLease();
    // Anything still waiting stays queued (and saved); its caller just learns that it hasn't been recorded yet.
    settleWaiters({ ok: false, reason: isTxActive() ? "transaction_in_progress" : state.blocked?.reason || (signer ? "queued" : "wallet_cannot_sign"), queued: true });
    emit();
    scheduleRetry();
  }
}

// ---- waiting for finalization: no prompts. First ask the server to settle by itself (reconcile is unsigned and only applies chain
// proof to a removal that was already authorised); only if nothing is pending there does the queued, signed update run. ----
function scheduleRetry() {
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  const list = loadQueue().filter((i) => signer && i.wallet === signer.wallet && i.waitUntil && (i.waitTries || 0) < lockAuthConfig.finalizeMaxTries);
  if (list.length === 0) return;
  const next = Math.min(...list.map((i) => i.waitUntil));
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    retryTick().catch(() => {});
  }, Math.max(20, next - Date.now()));
  state.retryTimer?.unref?.();
}

async function retryTick() {
  const opts = state.lastOpts;
  const due = loadQueue().filter((i) => signer && i.wallet === signer.wallet && i.waitUntil && i.waitUntil <= Date.now());
  if (due.length === 0) return scheduleRetry();
  if (isTxActive()) return scheduleRetry();
  const res = await lockRequest({ action: "reconcile" }, opts);
  const resolved = res?.view && !res.view.locked;
  if (resolved || res?.state === "RESOLVED") {
    // The server settled it by itself: the queued updates are moot.
    const ids = due.map((i) => i.id);
    mutate((list) => list.filter((i) => !ids.includes(i.id)));
    settleWaiters({ ok: true, settledByReconcile: true }, ids);
    emit();
    return scheduleRetry();
  }
  if (res?.reason === "awaiting_finalization" || res?.reason === "unavailable" || res?.reason === "rate_limited") {
    mutate((list) => list.map((i) => (due.some((d) => d.id === i.id) ? { ...i, waitUntil: Date.now() + lockAuthConfig.finalizeRetryMs, waitTries: (i.waitTries || 0) + 1 } : i)));
    emit();
    return scheduleRetry();
  }
  // Nothing pending on the server for it (e.g. the withdrawal was never recorded there): the signed update is the way, so let it run.
  mutate((list) => list.map((i) => (due.some((d) => d.id === i.id) ? { ...i, waitUntil: 0 } : i)));
  emit();
  if (state.declined) return;
  if (state.running) kickSoon(200); // a pass is already running; look again right after it
  else pump(opts).catch(() => {});
}

// ---- when the app becomes idle again, or another tab changes the queue, pick up whatever is waiting (never after a decline) ----
function kickSoon(delay) {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    if (!state.declined && !isTxActive()) pump(undefined).catch(() => {});
  }, delay);
  state.idleTimer?.unref?.();
}
onTxIdle(() => {
  emit();
  kickSoon(lockAuthConfig.idleDelayMs);
});
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (e) => {
    if (e.key === QUEUE_KEY || e.key === LEASE_KEY) {
      emit();
      kickSoon(200 + Math.floor(Math.random() * 400));
    }
  });
}

// Queues one lifecycle report. Resolves with the outcome (never rejects, never throws). `reconcile` is not signed: it carries no
// caller evidence and only applies what the chain proves about records that were already authorised.
export function reportLock(action, fields = {}, opts) {
  if (!NEEDS_LAUNCH.includes(action) || !lockEnforced() || !fields.wallet) return enqueueReport(action, fields, opts);
  // Pool reports only mean something for a launch the shared lock already holds for THIS wallet and mint. Check first (unsigned, read-only),
  // so no wallet prompt opens for an update the server could only refuse. Run one at a time so reports keep their order.
  const run = gateChain.then(async () => {
    const queuedLaunch = loadQueue().some((i) => i.wallet === fields.wallet && i.fields?.mint === fields.mint && i.action === "tokenCreated");
    if (!queuedLaunch) {
      const status = await fetchLockStatus({ fetchImpl: opts?.fetchImpl });
      if (status.ok && !launchMatches(status.view, fields.wallet, fields.mint)) {
        addNote(action, NO_LAUNCH_NOTE);
        return { ok: false, reason: "no_matching_launch", skipped: true };
      }
      // If the status can't be read, fall through: the server stays the judge and refuses anything illegal.
    }
    return enqueueReport(action, fields, opts);
  });
  gateChain = run.catch(() => {});
  return run.catch(() => ({ ok: false, reason: "unavailable", queued: true }));
}

function enqueueReport(action, fields = {}, opts) {
  try {
    if (!lockEnforced()) return Promise.resolve({ ok: true, enforced: false });
    if (!isSignedAction(action)) return lockRequest({ action, ...fields }, opts).catch(() => ({ ok: false, reason: "unavailable" }));
    const wallet = fields.wallet;
    if (!wallet) return Promise.resolve({ ok: false, reason: "bad_request" });
    if (opts) state.lastOpts = opts;
    const kept = pickFields(action, fields);
    const key = keyOf(action, kept);
    let id = null;
    // The same report again keeps its place in the queue (order is never inverted) and updates its fields in place.
    mutate((list) => {
      const existing = list.find((i) => i.wallet === wallet && keyOf(i.action, i.fields) === key);
      if (existing) {
        id = existing.id;
        return list.map((i) => (i.id === existing.id ? { ...i, fields: { ...i.fields, ...kept } } : i));
      }
      id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      return [...list, { id, action, wallet, fields: kept, createdAt: Date.now(), tries: 0 }];
    });
    return new Promise((resolve) => {
      state.waiters.set(id, [...(state.waiters.get(id) || []), resolve]);
      emit();
      if (isTxActive()) {
        settleWaiters({ ok: false, reason: "transaction_in_progress", queued: true }, [id]); // runs when the transaction is over
        return;
      }
      // After a decline (or while rate limited) nothing prompts by itself; the person authorises the waiting updates with one tap.
      if (state.declined || (state.blocked?.until && Date.now() < state.blocked.until)) {
        settleWaiters({ ok: false, reason: state.blocked?.reason || "signature_declined", queued: true }, [id]);
        return;
      }
      pump(opts).catch(() => settleWaiters({ ok: false, reason: "unavailable", queued: true }, [id]));
    });
  } catch {
    return Promise.resolve({ ok: false, reason: "unavailable", queued: true });
  }
}

// A user gesture (button): try the waiting updates now.
export function authoriseWaiting(opts) {
  return pump(opts, { gesture: true });
}

// On page load / wallet connect: if the shared lock is waiting on this wallet's pending operation, ask the server to settle it from
// the chain. Unsigned and read-only for the client; the server only applies what the chain proves.
export async function reconcileOnLoad(wallet, opts) {
  if (!lockEnforced() || !wallet) return { ok: false, reason: "not_enforced" };
  const status = await fetchLockStatus(opts);
  const v = status.view;
  if (!status.ok || !v?.locked || v.wallet !== wallet || !PENDING_SERVER_STATES.includes(v.state)) return { ok: false, reason: "nothing_pending" };
  return lockRequest({ action: "reconcile" }, opts);
}

export function resetLockAuthForTests({ keepStorage = false, opts } = {}) {
  for (const t of [state.retryTimer, state.idleTimer]) if (t) clearTimeout(t);
  state.retryTimer = null;
  state.idleTimer = null;
  state.running = false;
  state.declined = false;
  state.blocked = null;
  state.issues = [];
  state.notes = [];
  state.waiters.clear();
  state.memQueue = [];
  state.forceMem = false;
  state.storageOk = true;
  state.lastOpts = opts;
  signer = null;
  if (!keepStorage) {
    saveQueue([]);
    try {
      localStorage.removeItem(LEASE_KEY);
    } catch {
      // Nothing shared.
    }
  }
  view = { waiting: [], blocked: null, issues: [], notes: [], working: false, storageOk: true, txActive: false };
}

// ---- "Register Existing Pool": read-only inspection, then (only after explicit confirmation) a signed adoption ----
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isPoolAddress = (text) => B58.test(String(text || "").trim());

const inspectMessage = (res) => {
  switch (res?.reason) {
    case "not_found":
    case "account_not_found":
      return "No pool was found at that address on Devnet.";
    case "rate_limited":
      return lockMessage(res);
    case "unreadable":
      if (res?.kind === "rpc") return "Devnet didn't answer just now (the network may be busy or rate-limited). This isn't a verdict on the pool. Nothing was registered. Try again in a moment.";
      if (res?.kind === "internal") return "BALNEX's pool check hit an internal error. This isn't a verdict on the pool. Nothing was registered. Try again later.";
      return "The pool couldn't be read right now. Nothing was registered. Try again in a moment.";
    case "unavailable":
      return "BALNEX couldn't reach its pool check just now. This isn't a verdict on the pool. Nothing was registered. Try again in a moment.";
    default:
      return `That address isn't a pool BALNEX can verify (${res?.reason || "unreadable"}). Nothing was registered.`;
  }
};

// READ-ONLY: asks the server to look at a pool on-chain. Nothing is signed, nothing is recorded, nothing is locked.
// The answer is informational (it may be up to ~15 seconds old); registering re-reads the chain itself.
export async function inspectPoolReadOnly(poolRaw, opts) {
  const poolId = String(poolRaw || "").trim();
  if (!lockEnforced()) return { ok: false, reason: "not_enforced", message: "Only Devnet pools can be registered." };
  if (!isPoolAddress(poolId)) return { ok: false, reason: "bad_address", message: "That doesn't look like a pool address." };
  let res = await lockRequest({ action: "inspectPool", poolId }, opts);
  if (res?.reason === "unavailable") {
    // BALNEX's own endpoint didn't answer (read-only, safe to repeat once).
    await new Promise((r) => setTimeout(r, opts?.retryDelayMs ?? 600));
    res = await lockRequest({ action: "inspectPool", poolId }, opts);
  }
  if (!res || res.ok !== true || !res.evidence) {
    const temporary = res?.reason === "unavailable" || res?.reason === "unreadable" || res?.reason === "rate_limited" || !res;
    return { ok: false, reason: res?.reason || "unavailable", ...(res?.kind ? { kind: res.kind } : {}), retryable: temporary, message: inspectMessage(res) };
  }
  const e = res.evidence;
  return {
    ok: true,
    poolId,
    evidence: { poolId: e.poolId, mint: e.mint, creator: e.creator, lpMint: e.lpMint },
    hasLiquidity: res.hasLiquidity === true,
    drained: res.drained === true,
    cached: res.cached === true,
    ageMs: Number(res.ageMs) || 0,
  };
}

const adoptMessage = (res) => {
  switch (res?.reason) {
    case "not_pool_creator":
      return "Only the wallet that created this pool can register it. Switch to the creator's wallet.";
    case "pool_not_verified":
      return "The server couldn't verify this as a finalized Raydium pool yet. Nothing was registered.";
    case "pool_has_no_liquidity":
      return "This pool holds no liquidity, so there is nothing to protect and it wasn't registered.";
    case "mint_not_found":
      return "The pool's token couldn't be found on-chain. Nothing was registered.";
    case "chain_unavailable":
      return "The server couldn't read Devnet just now. Nothing was registered. Try again.";
    case "not_authorised":
    case "challenge_invalid":
    case "bad_signature":
      return lockMessage({ reason: "challenge_invalid" });
    default:
      return lockMessage(res);
  }
};

// Registers an existing pool with the shared lock. The wallet signs ONE authorisation message for this exact pool (never a
// transaction); the server then reads the pool at FINALIZED commitment itself and registers it only if it independently verifies
// (creator == this wallet, real pool, token exists, liquidity present). Never retried automatically, never queued.
export async function adoptExistingPool({ wallet, poolId, signMessage }, opts) {
  if (!lockEnforced()) return { ok: false, reason: "not_enforced", message: "Only Devnet pools can be registered." };
  if (!wallet || !isPoolAddress(poolId)) return { ok: false, reason: "bad_request", message: "That doesn't look like a pool address." };
  const res = await signedLockRequest("adoptExisting", { wallet, signMessage, poolId: String(poolId).trim() }, opts);
  if (res.ok) return { ok: true, state: res.state, evidence: res.evidence || null };
  return { ok: false, reason: res.reason || "unavailable", message: adoptMessage(res), view: res.view || null };
}
