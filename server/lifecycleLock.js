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
import { publicView, transition } from "../src/lib/lifecycleMachine.js";
import { evaluatePool, evidenceOf } from "../src/lib/poolEvidence.js";
import { originAllowed } from "./uploadMetadata.js";

export const MAX_TRIES = 4;
export const CLUSTERS = ["devnet"];
export const CPMM_DEVNET = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSkd1"];
const KEY = (cluster) => `balnex:global-lifecycle-lock:v1:${cluster}`;
const FIELDS = ["nonce", "proofSignature", "action", "cluster", "wallet", "mint", "poolId", "lpMint", "signature", "reservationId", "lastValidBlockHeight"];
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,100}$/;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_KEY = (cluster, nonce) => `balnex:lock-challenge:v1:${cluster}:${nonce}`;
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
  };
}

// In-memory store with the same atomic semantics. Used by the tests; never in production.
export function createMemoryStore({ now = Date.now } = {}) {
  const map = new Map();
  const expiry = new Map();
  return {
    map,
    put: async (key, value, ttlSec) => (map.set(key, value), expiry.set(key, now() + ttlSec * 1000), true),
    take: async (key) => {
      const v = map.get(key) ?? null;
      const dead = expiry.has(key) && now() > expiry.get(key);
      map.delete(key);
      expiry.delete(key);
      return dead ? null : v;
    },
    get: async (key) => map.get(key) ?? null,
    setIfAbsent: async (key, value) => (map.has(key) ? false : (map.set(key, value), true)),
    compareAndSet: async (key, expected, value) => (map.get(key) === expected ? (map.set(key, value), true) : false),
  };
}

export function storeFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
  const url = String(env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "").trim();
  const token = String(env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "").trim();
  return url && token ? createUpstashStore({ url, token, fetchImpl }) : null;
}

// ---------- Devnet reads (the machine only advances on what these report) ----------
export function createChain({ rpcUrl = "https://api.devnet.solana.com", fetchImpl = globalThis.fetch, cpmm = CPMM_DEVNET } = {}) {
  const rpc = async (method, params) => {
    const response = await fetchImpl(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!response.ok) throw new Error(`rpc ${response.status}`);
    const body = await response.json();
    if (body.error) throw new Error(`rpc error ${body.error.code}`);
    return body.result;
  };
  return {
    async mintExists(mint) {
      const r = await rpc("getAccountInfo", [mint, { encoding: "base64", commitment: "confirmed" }]);
      return Boolean(r?.value && TOKEN_PROGRAMS.includes(r.value.owner));
    },
    // Full independent check of one pool (see src/lib/poolEvidence.js). Never throws: unreadable -> { ok:false, reason:"unreadable" }.
    async pool(poolId) {
      const info = async (address, encoding = "base64") => (await rpc("getAccountInfo", [address, { encoding, commitment: "confirmed" }]))?.value || null;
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
      const { defaultDerive } = await import("../src/lib/lifecycleAudit.js"); // loaded on demand: needs @solana/web3.js
      return evaluatePool({ poolId, programId: cpmm, reads, derive: defaultDerive });
    },
    async txCheck(signature, poolId) {
      const s = await rpc("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
      const st = s?.value?.[0];
      if (!st) return { state: "notfound" };
      if (st.err) return { state: "failed" };
      if (st.confirmationStatus !== "confirmed" && st.confirmationStatus !== "finalized") return { state: "notfound" };
      let touchesPool = true;
      if (poolId) {
        const tx = await rpc("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
        const keys = tx?.transaction?.message?.accountKeys || [];
        touchesPool = keys.some((k) => (typeof k === "string" ? k : k?.pubkey) === poolId);
      }
      return { state: "confirmed", touchesPool };
    },
    async blockHeight() {
      return Number(await rpc("getBlockHeight", [{ commitment: "confirmed" }]));
    },
    async lpBalanceRaw(wallet, lpMint) {
      const r = await rpc("getTokenAccountsByOwner", [wallet, { mint: lpMint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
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
  if (req.nonce !== undefined && !(typeof req.nonce === "string" && /^[a-f0-9]{32}$/.test(req.nonce))) throw new LockRequestError(400, "bad_field", "Invalid nonce.");
  if (req.proofSignature !== undefined && !(typeof req.proofSignature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(req.proofSignature))) throw new LockRequestError(400, "bad_field", "Invalid signature.");
  if (req.reservationId !== undefined && !(typeof req.reservationId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(req.reservationId))) throw new LockRequestError(400, "bad_field", "Invalid reservationId.");
  if (req.lastValidBlockHeight !== undefined && !(Number.isSafeInteger(req.lastValidBlockHeight) && req.lastValidBlockHeight >= 0)) throw new LockRequestError(400, "bad_field", "Invalid lastValidBlockHeight.");
  return req;
}

// ---------- wallet-signed proof (a message signature, never a transaction) ----------
export const challengeMessage = ({ cluster, poolId, wallet, nonce, expires }) =>
  `BALNEX launch lock: register existing pool\nCluster: ${cluster}\nPool: ${poolId}\nWallet: ${wallet}\nNonce: ${nonce}\nExpires: ${expires}\nThis only proves you control this wallet. It sends no transaction and costs nothing.`;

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

// Issues a single-use challenge bound to (wallet, pool). The server stores it; the signed text is rebuilt from the stored copy.
export async function issueChallenge({ store, req, now = Date.now, randomNonce = () => crypto.randomBytes(16).toString("hex") }) {
  const nonce = randomNonce();
  const expires = now() + CHALLENGE_TTL_MS;
  await store.put(CHALLENGE_KEY(req.cluster, nonce), JSON.stringify({ wallet: req.wallet, poolId: req.poolId, expires }), Math.ceil(CHALLENGE_TTL_MS / 1000));
  return { ok: true, nonce, expires, message: challengeMessage({ cluster: req.cluster, poolId: req.poolId, wallet: req.wallet, nonce, expires }) };
}

// Consumes the challenge (even on failure, so it can never be retried) and checks the signature. { ok:true } or { ok:false, reason }.
export async function checkProof({ store, req, now = Date.now }) {
  if (!req.nonce || !req.proofSignature || !req.wallet || !req.poolId) return { ok: false, reason: "challenge_invalid" };
  const raw = await store.take(CHALLENGE_KEY(req.cluster, req.nonce));
  if (!raw) return { ok: false, reason: "challenge_invalid" };
  let c;
  try {
    c = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "challenge_invalid" };
  }
  if (c.wallet !== req.wallet || c.poolId !== req.poolId || !(c.expires > now())) return { ok: false, reason: "challenge_invalid" };
  const message = challengeMessage({ cluster: req.cluster, poolId: c.poolId, wallet: c.wallet, nonce: req.nonce, expires: c.expires });
  return verifyWalletSignature({ wallet: req.wallet, message, signatureBase64: req.proofSignature }) ? { ok: true } : { ok: false, reason: "bad_signature" };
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

// Actions that are not plain state transitions: the challenge, the read-only pool inspection, and the signature-gated adoption.
export async function route({ store, chain, req, now = Date.now }) {
  if (req.action === "challenge") {
    if (!req.wallet || !req.poolId) return { ok: false, reason: "bad_request" };
    return issueChallenge({ store, req, now });
  }
  if (req.action === "inspectPool") {
    if (!req.poolId) return { ok: false, reason: "bad_request" };
    // Read-only and public: reports what the chain says about the pool so the criteria can be checked against the real thing.
    const f = await chain.pool(req.poolId);
    return { ok: Boolean(f?.ok), reason: f?.ok ? undefined : f?.reason, detail: f?.ok ? undefined : f?.detail, evidence: evidenceOf(f), hasLiquidity: f?.ok ? f.hasLiquidity : undefined, drained: f?.ok ? f.drained : undefined };
  }
  if (req.action === "adoptExisting") {
    const proof = await checkProof({ store, req, now });
    if (!proof.ok) return { ok: false, reason: proof.reason };
    return applyRequest({ store, chain, req: { ...req, proof: true }, now });
  }
  return applyRequest({ store, chain, req, now });
}

export function createHandler({ env = process.env, fetchImpl = globalThis.fetch, store: injected, chain: injectedChain, now = Date.now, logger = console } = {}) {
  return async function handler(req, res) {
    try {
      const store = injected || storeFromEnv(env, fetchImpl);
      const chain = injectedChain || createChain({ rpcUrl: String(env.SOLANA_RPC_URL_DEVNET || "").trim() || undefined, fetchImpl });
      if (req.method === "GET") {
        if (!store) return send(res, 200, { configured: false });
        const url = new URL(req.url || "/", "http://x");
        const cluster = url.searchParams.get("cluster") || "devnet";
        if (!CLUSTERS.includes(cluster)) return send(res, 400, { error: { code: "bad_cluster", message: "Only Devnet is locked by this service." } });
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
      return send(res, 200, await route({ store, chain, req: parsed, now }));
    } catch (err) {
      if (err instanceof LockRequestError) return send(res, err.status, { error: { code: err.code, message: err.message } });
      logger.error?.("lifecycle-lock unexpected error:", err?.name || "Error"); // type only, never request data or secrets
      return send(res, 503, { error: { code: "store_unavailable", message: "The shared launch lock couldn't be reached." } });
    }
  };
}
