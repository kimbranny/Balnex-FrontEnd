// Server side of the GLOBAL single-token lifecycle lock (Vercel Serverless Function, see api/lifecycle-lock.js).
//
//   GET  /api/lifecycle-lock?cluster=devnet   -> { configured, view }             (public chain data only)
//   POST /api/lifecycle-lock                  -> { ok, state, ... }               { cluster, action, ...fields }
//
// The record lives in ONE key of a shared Redis (Upstash / Vercel KV REST API). Every write is atomic: SET NX for the first
// record, and a compare-and-set (Lua, exact stored string) for every change, so two simultaneous requests can never both win.
// A conflict re-reads the record and re-applies the request (it is a pure function of record + request), up to MAX_TRIES.
// The state machine is in src/lib/lifecycleMachine.js; this file adds storage, Devnet reads and HTTP handling.
//
// Environment (server-side only, no VITE_ prefix; never sent to the browser):
//   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN   (or KV_REST_API_URL + KV_REST_API_TOKEN)
//   SOLANA_RPC_URL_DEVNET   optional, defaults to the public Devnet endpoint
// Only Devnet is locked by this service; Mainnet behaviour is unchanged (requests for other clusters are refused).
import crypto from "node:crypto";
import { SIGNED_ACTIONS, publicView, transition } from "../src/lib/lifecycleMachine.js";
import { evaluatePool, evidenceOf } from "../src/lib/poolEvidence.js";
import { originAllowed } from "./uploadMetadata.js";

export const MAX_TRIES = 4;
export const CLUSTERS = ["devnet"];
export const CPMM_DEVNET = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSkd1"];
const KEY = (cluster) => `balnex:global-lifecycle-lock:v1:${cluster}`;
const FIELDS = ["forAction", "nonce", "proofSignature", "action", "cluster", "wallet", "mint", "poolId", "lpMint", "signature", "reservationId", "lastValidBlockHeight"];
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,100}$/;
export const CHALLENGE_TTL_MS = 2 * 60 * 1000;
export const INSPECT_CACHE_SEC = 15;
const CHALLENGE_KEY = (cluster, nonce) => `balnex:lock-challenge:v1:${cluster}:${nonce}`;
const SLOT_KEY = (cluster, wallet, action, resource) => `balnex:lock-challenge-slot:v1:${cluster}:${wallet}:${action}:${resource}`;
const INSPECT_KEY = (cluster, poolId) => `balnex:lock-inspect:v1:${cluster}:${poolId}`;
const ACTIONS = ["challenge", "inspectPool", "adoptExisting", "status", "acquire", "release", "tokenCreated", "abandon", "poolPending", "poolRunning", "addPending", "removalPending", "removalVerified", "interrupted", "reconcile"];

export class LockRequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- storage ----------
export function createUpstashStore({ url, token, fetchImpl = globalThis.fetch }) {
  const run = async (command) => {
    const response = await fetchImpl(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(command) });
    if (!response.ok) throw new Error(`store answered ${response.status}`);
    const body = await response.json();
    if (body.error) throw new Error("store error");
    return body.result;
  };
  return {
    get: (key) => run(["GET", key]),
    setIfAbsent: async (key, value) => (await run(["SET", key, value, "NX"])) === "OK",
    compareAndSet: async (key, expected, value) =>
      Number(await run(["EVAL", "if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('SET',KEYS[1],ARGV[2]) return 1 else return 0 end", "1", key, expected, value])) === 1,
    // Short-lived single-use values (signature challenges): stored with an expiry, and taken atomically (GETDEL) so one can't be used twice.
    put: async (key, value, ttlSec) => (await run(["SET", key, value, "EX", String(ttlSec)])) === "OK",
    take: (key) => run(["GETDEL", key]),
    del: async (key) => Number(await run(["DEL", key])) >= 0,
    // Atomic counter with an expiry set on first use (fixed-window rate limiting shared by every function instance).
    incr: async (key, windowSec) => Number(await run(["EVAL", "local c=redis.call('INCR',KEYS[1]) if c==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end return c", "1", key, String(windowSec)])),
  };
}

// In-memory store with the same atomic semantics. Used by the tests; never in production.
export function createMemoryStore({ now = Date.now } = {}) {
  const map = new Map();
  const expiry = new Map();
  const live = (key) => {
    if (expiry.has(key) && now() > expiry.get(key)) {
      map.delete(key);
      expiry.delete(key);
    }
    return map.has(key);
  };
  return {
    map,
    put: async (key, value, ttlSec) => (map.set(key, value), expiry.set(key, now() + ttlSec * 1000), true),
    take: async (key) => {
      const v = live(key) ? map.get(key) : null;
      map.delete(key);
      expiry.delete(key);
      return v;
    },
    del: async (key) => (map.delete(key), expiry.delete(key), true),
    incr: async (key, windowSec) => {
      if (!live(key)) {
        map.set(key, 0);
        expiry.set(key, now() + windowSec * 1000);
      }
      map.set(key, map.get(key) + 1);
      return map.get(key);
    },
    get: async (key) => (live(key) ? map.get(key) : null),
    setIfAbsent: async (key, value) => (live(key) ? false : (map.set(key, value), true)),
    compareAndSet: async (key, expected, value) => (live(key) && map.get(key) === expected ? (map.set(key, value), true) : false),
  };
}

export function storeFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
  const url = String(env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "").trim();
  const token = String(env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "").trim();
  return url && token ? createUpstashStore({ url, token, fetchImpl }) : null;
}

// Diagnostic line for a failed dynamic import: the error's name, code and a short message, for the server log ONLY (never sent to the
// browser). It reads nothing but the error: no environment variables, request data or credentials. As a precaution against a message
// that echoes one, URLs of any scheme (https, rediss, wss ...; local file: paths are kept, they name the missing module) and long
// token-like strings are masked BEFORE the text is shortened, and the result is a single line.
export function describeLoadError(err, maxMessage = 300) {
  const clip = (value, max) => {
    try {
      return String(value ?? "").replace(/\b(?!file:)[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+/g, "[url]").replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").replace(/\s+/g, " ").trim().slice(0, max);
    } catch {
      return "unprintable";
    }
  };
  return `name=${clip(err?.name || "Error", 60)} code=${clip(err?.code || "none", 60)} message=${clip(err?.message ?? err, maxMessage)}`;
}

// Bounds for the drained-pool history read (a Vercel function has seconds, not minutes): a longer history is refused, not guessed.
export const HISTORY_SIGNATURE_LIMIT = 50;
export const HISTORY_FETCH_LIMIT = 30;
const HISTORY_FETCH_PARALLEL = 5;

// ---------- Devnet reads (the machine only advances on what these report) ----------
export function createChain({ rpcUrl = "https://api.devnet.solana.com", fetchImpl = globalThis.fetch, cpmm = CPMM_DEVNET, retries = 1, retryDelayMs = 400, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  // Devnet read failures are tagged (`rpc: true`) so "the network failed" is never confused with "the pool is invalid". Temporary
  // failures (network error, HTTP 429/5xx, rate-limit error codes) are retried a bounded number of times; nothing else is.
  const rpcError = (message, retryable) => Object.assign(new Error(message), { rpc: true, retryable });
  const rpcOnce = async (method, params) => {
    let response;
    try {
      response = await fetchImpl(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    } catch {
      throw rpcError("rpc network error", true);
    }
    if (!response.ok) throw rpcError(`rpc ${response.status}`, response.status === 429 || response.status >= 500);
    let body;
    try {
      body = await response.json();
    } catch {
      throw rpcError("rpc bad answer", true);
    }
    if (body.error) throw rpcError(`rpc error ${body.error.code}`, [-32005, -32004, -32009, -32014, -32016].includes(Number(body.error.code)));
    return body.result;
  };
  const rpc = async (method, params) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rpcOnce(method, params);
      } catch (err) {
        if (!err?.retryable || attempt >= retries) throw err;
        await sleep(retryDelayMs * (attempt + 1));
      }
    }
  };
  return {
    async mintExists(mint) {
      const r = await rpc("getAccountInfo", [mint, { encoding: "base64", commitment: "confirmed" }]);
      return Boolean(r?.value && TOKEN_PROGRAMS.includes(r.value.owner));
    },
    // Full independent check of one pool (see src/lib/poolEvidence.js). Never throws: unreadable -> { ok:false, reason:"unreadable" }.
    async pool(poolId, commitment = "confirmed") {
      const info = async (address, encoding = "base64") => (await rpc("getAccountInfo", [address, { encoding, commitment }]))?.value || null;
      const reads = {
        account: async (address) => {
          const v = await info(address);
          return v ? { owner: v.owner, data: Uint8Array.from(Buffer.from(v.data[0], "base64")) } : null;
        },
        tokenAccount: async (address) => {
          const v = await info(address, "jsonParsed");
          const p = v?.data?.parsed;
          return p?.type === "account" ? { mint: p.info.mint, owner: p.info.owner, amount: BigInt(p.info.tokenAmount.amount) } : null;
        },
        mintSupply: async (address) => {
          const v = await info(address, "jsonParsed");
          return v?.data?.parsed?.type === "mint" ? BigInt(v.data.parsed.info.supply) : null;
        },
      };
      let defaultDerive;
      try {
        ({ defaultDerive } = await import("../src/lib/lifecycleAudit.js")); // loaded on demand: needs @solana/web3.js
      } catch (err) {
        console.error("lifecycle-lock: address derivation failed to load", describeLoadError(err), `node=${process.version}`);
        return { ok: false, reason: "unreadable", detail: "address derivation unavailable", kind: "internal" };
      }
      return evaluatePool({ poolId, programId: cpmm, reads, derive: defaultDerive });
    },
    // state: "finalized" | "confirmed" | "failed" | "notfound" (a merely "processed" transaction counts as not found yet).
    async txCheck(signature, poolId) {
      const sv = await rpc("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
      const st = sv?.value?.[0];
      if (!st) return { state: "notfound" };
      if (st.err) return { state: "failed" };
      if (st.confirmationStatus !== "confirmed" && st.confirmationStatus !== "finalized") return { state: "notfound" };
      let touchesPool = true;
      if (poolId) {
        const tx = await rpc("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
        const keys = tx?.transaction?.message?.accountKeys || [];
        touchesPool = keys.some((k) => (typeof k === "string" ? k : k?.pubkey) === poolId);
      }
      return { state: st.confirmationStatus, touchesPool };
    },
    // RAW finalized history of one pool's LP mint, for src/lib/drainedPool.js (which judges it; nothing is decided here). Read-only.
    // complete:false (with why) when the history can't be proven whole: too long for one request, or a transaction can't be fetched.
    // A transport failure throws an rpc-tagged error, which the caller treats as "unreadable", never as a verdict.
    async poolHistory(pool, { creationSignature } = {}) {
      const result = { complete: false, programId: cpmm, txs: [], failedCount: 0, creationTx: null };
      if (!pool?.lpMint || !creationSignature) return { ...result, why: "history_incomplete", detail: "missing LP mint or creation signature" };
      const list = await rpc("getSignaturesForAddress", [pool.lpMint, { commitment: "finalized", limit: HISTORY_SIGNATURE_LIMIT }]);
      if (!Array.isArray(list)) throw rpcError("rpc bad answer", false);
      // Fewer entries than the limit means the end of the history was reached; a full page might not be everything.
      if (list.length >= HISTORY_SIGNATURE_LIMIT) return { ...result, why: "history_too_long", detail: `${list.length}+ transactions touch the LP mint` };
      const landed = list.filter((e) => !e?.err);
      result.failedCount = list.length - landed.length;
      if (landed.some((e) => typeof e?.signature !== "string")) throw rpcError("rpc bad answer", false);
      if (landed.length > HISTORY_FETCH_LIMIT) return { ...result, why: "history_too_long", detail: `${landed.length} successful transactions touch the LP mint` };
      const getTx = (signature) => rpc("getTransaction", [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }]);
      for (let i = 0; i < landed.length; i += HISTORY_FETCH_PARALLEL) {
        const chunk = landed.slice(i, i + HISTORY_FETCH_PARALLEL);
        const got = await Promise.all(chunk.map((e) => getTx(e.signature)));
        for (let j = 0; j < chunk.length; j += 1) {
          if (!got[j]) return { ...result, txs: [], why: "history_incomplete", detail: `transaction ${chunk[j].signature.slice(0, 8)}... isn't available at finalized commitment` };
          result.txs.push({ signature: chunk[j].signature, tx: got[j] });
        }
      }
      result.creationTx = await getTx(creationSignature); // fetched on its own; the history above is never trusted to supply it
      return { ...result, complete: true };
    },
    async blockHeight(commitment = "confirmed") {
      return Number(await rpc("getBlockHeight", [{ commitment }]));
    },
    async lpBalanceRaw(wallet, lpMint, commitment = "confirmed") {
      const r = await rpc("getTokenAccountsByOwner", [wallet, { mint: lpMint }, { encoding: "jsonParsed", commitment }]);
      let total = 0n;
      for (const a of r?.value || []) total += BigInt(a.account.data.parsed.info.tokenAmount.amount);
      return total.toString();
    },
  };
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function decodeBase58(text) {
  let num = 0n;
  for (const ch of text) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return [];
    num = num * 58n + BigInt(i);
  }
  const out = [];
  while (num > 0n) {
    out.unshift(Number(num & 255n));
    num >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return out;
}

// ---------- request validation ----------
export function parseRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new LockRequestError(400, "bad_body", "The request couldn't be read.");
  const req = {};
  for (const f of FIELDS) if (body[f] !== undefined) req[f] = body[f];
  if (!CLUSTERS.includes(req.cluster)) throw new LockRequestError(400, "bad_cluster", "Only Devnet is locked by this service.");
  if (!ACTIONS.includes(req.action)) throw new LockRequestError(400, "bad_action", "Unknown action.");
  for (const f of ["wallet", "mint", "poolId", "lpMint"]) if (req[f] !== undefined && !(typeof req[f] === "string" && B58.test(req[f]))) throw new LockRequestError(400, "bad_field", `Invalid ${f}.`);
  if (req.signature !== undefined && !(typeof req.signature === "string" && SIG.test(req.signature))) throw new LockRequestError(400, "bad_field", "Invalid signature.");
  if (req.forAction !== undefined && !SIGNED_ACTIONS.includes(req.forAction)) throw new LockRequestError(400, "bad_field", "Invalid forAction.");
  if (req.nonce !== undefined && !(typeof req.nonce === "string" && /^[a-f0-9]{32}$/.test(req.nonce))) throw new LockRequestError(400, "bad_field", "Invalid nonce.");
  if (req.proofSignature !== undefined && !(typeof req.proofSignature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(req.proofSignature))) throw new LockRequestError(400, "bad_field", "Invalid signature.");
  if (req.reservationId !== undefined && !(typeof req.reservationId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(req.reservationId))) throw new LockRequestError(400, "bad_field", "Invalid reservationId.");
  if (req.lastValidBlockHeight !== undefined && !(Number.isSafeInteger(req.lastValidBlockHeight) && req.lastValidBlockHeight >= 0)) throw new LockRequestError(400, "bad_field", "Invalid lastValidBlockHeight.");
  return req;
}

// ---------- wallet-signed authorisation (a message signature, never a transaction) ----------
// Each signed action binds the wallet, the cluster, the exact action and the resources it acts on. A signature for one
// request can't authorise any other (different action, wallet, mint, pool, transaction signature, reservation or expiry height).
export const BINDINGS = {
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

// The exact thing a signature covers, or null when a required field is missing.
export function scopeOf(action, req) {
  const b = BINDINGS[action];
  if (!b || !req?.wallet) return null;
  const scope = { action, wallet: req.wallet };
  for (const f of b.need) {
    if (req[f] === undefined || req[f] === null || req[f] === "") return null;
    scope[f] = String(req[f]);
  }
  for (const f of b.opt) scope[f] = req[f] === undefined || req[f] === null ? "none" : String(req[f]);
  return scope;
}

export function challengeMessage({ cluster, scope, nonce, expires }) {
  const bound = Object.entries(scope).filter(([k]) => k !== "action" && k !== "wallet").map(([k, v]) => `${k}: ${v}`);
  return [`BALNEX launch lock: authorise ${scope.action}`, `Cluster: ${cluster}`, `Action: ${scope.action}`, `Wallet: ${scope.wallet}`, ...bound, `Nonce: ${nonce}`, `Expires: ${expires}`, "This only proves you control this wallet. It sends no transaction and costs nothing."].join("\n");
}

const decodeBase58Bytes = (text) => Uint8Array.from(decodeBase58(text));
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// Ed25519 check with Node's built-in crypto (no dependency). Returns false for ANY malformed input.
export function verifyWalletSignature({ wallet, message, signatureBase64 }) {
  try {
    const key = decodeBase58Bytes(wallet);
    const sig = Buffer.from(signatureBase64, "base64");
    if (key.length !== 32 || sig.length !== 64) return false;
    const publicKey = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(key)]), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(message, "utf8"), publicKey, sig);
  } catch {
    return false;
  }
}

const slotOf = (cluster, scope) => SLOT_KEY(cluster, scope.wallet, scope.action, scope.poolId || scope.mint || scope.reservationId || "-");

// Issues a single-use challenge. Only ONE is outstanding per (wallet, action, resource): a new request supersedes the previous
// one (whose nonce stops working), so a lost popup can simply be asked again. The stored copy is what gets verified.
export async function issueChallenge({ store, req, now = Date.now, randomNonce = () => crypto.randomBytes(16).toString("hex") }) {
  const scope = scopeOf(req.forAction, req);
  if (!scope) return { ok: false, reason: "bad_request", why: "missing fields for this action" };
  const nonce = randomNonce();
  const expires = now() + CHALLENGE_TTL_MS;
  const ttl = Math.ceil(CHALLENGE_TTL_MS / 1000);
  await store.put(CHALLENGE_KEY(req.cluster, nonce), JSON.stringify({ scope, expires }), ttl);
  await store.put(slotOf(req.cluster, scope), nonce, ttl);
  return { ok: true, nonce, expires, forAction: req.forAction, message: challengeMessage({ cluster: req.cluster, scope, nonce, expires }) };
}

// Consumes the challenge (even on failure, so it can never be retried), then checks that it is the CURRENT one for this wallet and
// resource, that it covers exactly this request, that it hasn't expired, and the signature. { ok:true } or { ok:false, reason }.
export async function checkProof({ store, req, now = Date.now }) {
  const invalid = { ok: false, reason: "challenge_invalid" };
  if (!req.nonce || !req.proofSignature || !req.wallet) return invalid;
  const scope = scopeOf(req.action, req);
  if (!scope) return invalid;
  const raw = await store.take(CHALLENGE_KEY(req.cluster, req.nonce));
  if (!raw) return invalid;
  let c;
  try {
    c = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (JSON.stringify(c.scope) !== JSON.stringify(scope) || !(c.expires > now())) return invalid;
  const slot = slotOf(req.cluster, scope);
  if ((await store.get(slot)) !== req.nonce) return invalid; // superseded by a newer challenge
  await store.del(slot);
  const message = challengeMessage({ cluster: req.cluster, scope: c.scope, nonce: req.nonce, expires: c.expires });
  return verifyWalletSignature({ wallet: req.wallet, message, signatureBase64: req.proofSignature }) ? { ok: true } : { ok: false, reason: "bad_signature" };
}

// ---------- rate limiting (Redis-backed, shared by every function instance, fixed windows) ----------
export const LIMITS = {
  challenge: { limit: 12, windowSec: 600, global: 240 },
  inspect: { limit: 10, windowSec: 300, global: 120 },
  write: { limit: 40, windowSec: 600, global: 400 },
  reconcile: { limit: 30, windowSec: 60, global: 600 },
  read: { limit: 120, windowSec: 60, global: 1500 },
};
export const bucketOf = (action) => (action === "challenge" ? "challenge" : action === "inspectPool" ? "inspect" : action === "reconcile" ? "reconcile" : action === "status" ? "read" : "write");

export function visitorOf(headers = {}) {
  const raw = headers["x-vercel-forwarded-for"] || headers["x-real-ip"] || headers["x-forwarded-for"] || "";
  const ip = String(raw).split(",")[0].trim().slice(0, 64) || "unknown";
  return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24); // never stores the address itself
}

// { ok:true } or { ok:false, retryAfterSec }. A store failure throws: the caller fails closed.
export async function rateLimit({ store, bucket, visitor, now = Date.now, limits = LIMITS }) {
  const cfg = limits[bucket];
  const nowSec = Math.floor(now() / 1000);
  const slot = Math.floor(nowSec / cfg.windowSec);
  const retryAfterSec = Math.max(1, cfg.windowSec - (nowSec % cfg.windowSec));
  const mine = await store.incr(`balnex:lock-rl:v1:${bucket}:${visitor}:${slot}`, cfg.windowSec);
  if (mine > cfg.limit) return { ok: false, retryAfterSec };
  const all = await store.incr(`balnex:lock-rl:v1:${bucket}:ALL:${slot}`, cfg.windowSec);
  return all > cfg.global ? { ok: false, retryAfterSec } : { ok: true };
}

// Applies a request to the shared record atomically. Returns the machine's result plus the public view.
export async function applyRequest({ store, chain, req, now = Date.now, maxTries = MAX_TRIES }) {
  const key = KEY(req.cluster);
  for (let attempt = 0; attempt < maxTries; attempt += 1) {
    const raw = await store.get(key);
    const record = raw ? JSON.parse(raw) : null;
    const out = await transition(record, req, chain, now());
    if (!out.changed) return { ...out.result, view: out.result.view || publicView(record, now()) };
    const next = JSON.stringify(out.record);
    const won = raw ? await store.compareAndSet(key, raw, next) : await store.setIfAbsent(key, next);
    if (won) return { ...out.result, view: publicView(out.record, now()) };
    // Lost a race: another request changed the record. Re-read and re-apply against the new state.
  }
  return { ok: false, reason: "contended", detail: "Too many simultaneous requests. Try again." };
}

function send(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

// Cached, read-only pool inspection. The cache is for the inspect endpoint ONLY: the lock itself never reads it, so a stale answer
// can never authorise an adoption or a resolution (those always re-read the chain, at finalized commitment).
export async function inspectPool({ store, chain, req, now = Date.now }) {
  const key = INSPECT_KEY(req.cluster, req.poolId);
  const hit = await store.get(key);
  if (hit) {
    try {
      const c = JSON.parse(hit);
      return { ...c.answer, cached: true, ageMs: now() - c.at, note: "Informational only. Adoption and resolution always re-read the chain." };
    } catch {
      // fall through to a fresh read
    }
  }
  const f = await chain.pool(req.poolId);
  const answer = { ok: Boolean(f?.ok), reason: f?.ok ? undefined : f?.reason, detail: f?.ok ? undefined : f?.detail, ...(f?.ok ? {} : { kind: f?.kind }), evidence: evidenceOf(f), hasLiquidity: f?.ok ? f.hasLiquidity : undefined, drained: f?.ok ? f.drained : undefined };
  if (f?.reason !== "unreadable") await store.put(key, JSON.stringify({ at: now(), answer }), INSPECT_CACHE_SEC); // never cache "couldn't read"
  return { ...answer, cached: false };
}

// Routes a request: challenge issue, read-only inspection, wallet-signed actions, and the one unsigned state action (`reconcile`).
export async function route({ store, chain, req, now = Date.now }) {
  if (req.action === "challenge") {
    if (!req.forAction || !req.wallet) return { ok: false, reason: "bad_request" };
    return issueChallenge({ store, req, now });
  }
  if (req.action === "inspectPool") {
    if (!req.poolId) return { ok: false, reason: "bad_request" };
    return inspectPool({ store, chain, req, now });
  }
  if (SIGNED_ACTIONS.includes(req.action)) {
    const proof = await checkProof({ store, req, now });
    if (!proof.ok) return { ok: false, reason: proof.reason };
    return applyRequest({ store, chain, req: { ...req, proof: true }, now }); // `proof` exists only here, set by the server
  }
  return applyRequest({ store, chain, req, now });
}

export function createHandler({ env = process.env, fetchImpl = globalThis.fetch, store: injected, chain: injectedChain, now = Date.now, logger = console, limits = LIMITS } = {}) {
  return async function handler(req, res) {
    try {
      const store = injected || storeFromEnv(env, fetchImpl);
      const chain = injectedChain || createChain({ rpcUrl: String(env.SOLANA_RPC_URL_DEVNET || "").trim() || undefined, fetchImpl });
      const visitor = visitorOf(req.headers);
      const limited = async (bucket) => {
        const gate = await rateLimit({ store, bucket, visitor, now, limits });
        if (gate.ok) return null;
        send(res, 429, { error: { code: "rate_limited", message: "Too many requests. Wait a little and try again." } }, { "Retry-After": String(gate.retryAfterSec) });
        return true;
      };
      if (req.method === "GET") {
        if (!store) return send(res, 200, { configured: false });
        const url = new URL(req.url || "/", "http://x");
        const cluster = url.searchParams.get("cluster") || "devnet";
        if (!CLUSTERS.includes(cluster)) return send(res, 400, { error: { code: "bad_cluster", message: "Only Devnet is locked by this service." } });
        if (await limited("read")) return undefined;
        const raw = await store.get(KEY(cluster));
        return send(res, 200, { configured: true, view: publicView(raw ? JSON.parse(raw) : null, now()) });
      }
      if (req.method !== "POST") return send(res, 405, { error: { code: "method", message: "Use GET or POST." } }, { Allow: "GET, POST" });
      if (!originAllowed(req.headers)) throw new LockRequestError(403, "origin", "This request isn't allowed from here.");
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) throw new LockRequestError(415, "content_type", "Send JSON.");
      if (!store) throw new LockRequestError(503, "not_configured", "The shared launch lock isn't set up on this site.");
      let body;
      try {
        body = req.body;
      } catch {
        throw new LockRequestError(400, "bad_body", "The request couldn't be read.");
      }
      const parsed = parseRequest(body);
      if (await limited(bucketOf(parsed.action))) return undefined; // limits apply BEFORE any chain read or write
      return send(res, 200, await route({ store, chain, req: parsed, now }));
    } catch (err) {
      if (err instanceof LockRequestError) return send(res, err.status, { error: { code: err.code, message: err.message } });
      logger.error?.("lifecycle-lock unexpected error:", err?.name || "Error"); // type only, never request data or secrets
      return send(res, 503, { error: { code: "store_unavailable", message: "The shared launch lock couldn't be reached." } });
    }
  };
}
