// Server-side logo + metadata upload (runs as a Vercel Serverless Function, see api/upload-metadata.js).
// The Pinata JWT lives ONLY here, read from the PINATA_JWT environment variable at request time. It is never sent
// to the browser, never logged, never echoed in an error, and (because it has no VITE_ prefix) never compiled into
// the frontend bundle.
//
//   GET  /api/upload-metadata   -> { configured: boolean }            (never reveals the key)
//   POST /api/upload-metadata   -> { cid }
//        { kind: "image", mime, filename, data }   data = base64 of the image bytes
//        { kind: "json",  name, symbol, description, imageUri, imageMime }
//
// Image: PNG/JPEG/WEBP only, real format checked from the bytes, at most 2 MB.
// JSON: built HERE from validated fields (the browser can't make this endpoint pin arbitrary content).
// Abuse limits: same-origin requests only, JSON bodies only, size caps, and a best-effort per-visitor rate limit.
// The in-memory limiter is per server instance (Vercel may run several and recycles them), so it slows abuse but is
// not a guarantee; add a Vercel Firewall rate-limit rule for a hard limit (docs/DEPLOYMENT.md).
import { IMAGE_TYPES, MAX_DESCRIPTION_CHARS, MAX_IMAGE_BYTES, buildMetadataJson, isCid, validateImage } from "../src/lib/tokenMetadata.js";
import { SOCIAL_KEYS, normalizeSocials } from "../src/lib/socialLinks.js";

export const PINATA_ENDPOINT = "https://api.pinata.cloud/pinning/pinFileToIPFS";
export const MAX_BODY_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 2048; // base64 of the largest image + fields
export const MAX_NAME_BYTES = 32; // same limits as the on-chain Metaplex account (src/lib/metadataCodec.js)
export const MAX_SYMBOL_BYTES = 10;
export const UPSTREAM_TIMEOUT_MS = 9000; // under Vercel's shortest default function limit
export const RATE_LIMIT = { windowMs: 10 * 60 * 1000, perVisitor: 12, global: 240 };

const bytesOf = (s) => new TextEncoder().encode(s).length;
// Control characters (other than ordinary space) have no place in a token name, symbol or description.
const hasControl = (s) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s);
// Name and symbol are single-line: tabs and line breaks are refused as well (the description may keep line breaks).
const hasAnyControl = (s) => /[\u0000-\u001f\u007f]/.test(s);

export class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- rate limiting (best effort, in memory) ----------
export function createLimiter({ windowMs = RATE_LIMIT.windowMs, perVisitor = RATE_LIMIT.perVisitor, global = RATE_LIMIT.global, maxVisitors = 5000 } = {}) {
  const hits = new Map(); // visitor -> [timestamps]
  let all = [];
  return function check(visitor, now = Date.now()) {
    const cutoff = now - windowMs;
    all = all.filter((t) => t > cutoff);
    if (hits.size > maxVisitors) hits.clear(); // bounded memory
    const mine = (hits.get(visitor) || []).filter((t) => t > cutoff);
    if (mine.length >= perVisitor) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((mine[0] + windowMs - now) / 1000)) };
    if (all.length >= global) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((all[0] + windowMs - now) / 1000)) };
    mine.push(now);
    all.push(now);
    hits.set(visitor, mine);
    return { ok: true };
  };
}

// Vercel sets these from the real connection, replacing anything the caller sent.
export function visitorId(headers = {}) {
  const raw = headers["x-vercel-forwarded-for"] || headers["x-real-ip"] || headers["x-forwarded-for"] || "";
  return String(raw).split(",")[0].trim().slice(0, 64) || "unknown";
}

// Browsers always send Origin on a cross-origin or POST request; it must be this site. (A script outside a browser can
// forge it, which is what the rate limit and size caps are for.)
export function originAllowed(headers = {}) {
  const origin = headers.origin;
  const host = headers["x-forwarded-host"] || headers.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === String(host).split(",")[0].trim();
  } catch {
    return false;
  }
}

// ---------- input validation ----------
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const safeName = (value, fallback) => (String(value || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || fallback);

export function parseImageRequest(body) {
  const mime = String(body.mime || "").toLowerCase();
  if (!IMAGE_TYPES.includes(mime)) throw new RequestError(400, "bad_image", "Please use a PNG, JPG or WEBP image.");
  const data = typeof body.data === "string" ? body.data : "";
  if (!data || data.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) throw new RequestError(413, "too_large", "Please choose an image smaller than 2MB.");
  if (data.length % 4 !== 0 || !BASE64.test(data)) throw new RequestError(400, "bad_image", "The logo isn't a readable image.");
  const bytes = Uint8Array.from(Buffer.from(data, "base64"));
  const problem = validateImage({ mime, bytes });
  if (problem) throw new RequestError(/smaller than 2MB/.test(problem) ? 413 : 400, /smaller than 2MB/.test(problem) ? "too_large" : "bad_image", problem);
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  return { bytes, mime, filename: `${safeName(body.filename && String(body.filename).replace(/\.[^.]*$/, ""), "logo")}.${ext}` };
}

export function parseJsonRequest(body) {
  const text = (v, label, singleLine = false) => {
    if (typeof v !== "string") throw new RequestError(400, "bad_fields", `${label} must be text.`);
    if (singleLine ? hasAnyControl(v) : hasControl(v)) throw new RequestError(400, "bad_fields", `${label} contains characters that aren't allowed.`);
    return v;
  };
  const name = text(body.name, "The token name", true).trim();
  const symbol = text(body.symbol, "The token symbol", true).trim();
  const description = body.description === undefined ? "" : text(body.description, "The description").trim();
  if (!name || bytesOf(name) > MAX_NAME_BYTES) throw new RequestError(400, "bad_fields", `The token name is required and can be at most ${MAX_NAME_BYTES} bytes.`);
  if (!symbol || bytesOf(symbol) > MAX_SYMBOL_BYTES) throw new RequestError(400, "bad_fields", `The token symbol is required and can be at most ${MAX_SYMBOL_BYTES} bytes.`);
  if (description.length > MAX_DESCRIPTION_CHARS) throw new RequestError(400, "bad_fields", `The description can be at most ${MAX_DESCRIPTION_CHARS} characters.`);
  let imageUri = "";
  if (body.imageUri) {
    imageUri = String(body.imageUri);
    const cid = imageUri.slice(imageUri.lastIndexOf("/") + 1);
    if (imageUri.length > 190 || !/^https:\/\/[A-Za-z0-9.\-_/:%]+$/.test(imageUri) || !isCid(cid)) throw new RequestError(400, "bad_fields", "The image address isn't a valid IPFS address.");
  }
  const imageMime = body.imageMime && IMAGE_TYPES.includes(String(body.imageMime)) ? String(body.imageMime) : "";
  // Optional social links: only the four known keys, each re-validated with the same rules the form uses.
  let socials;
  if (body.socials !== undefined) {
    if (!body.socials || typeof body.socials !== "object" || Array.isArray(body.socials)) throw new RequestError(400, "bad_fields", "The social links must be an object.");
    const unknown = Object.keys(body.socials).filter((k) => !SOCIAL_KEYS.includes(k));
    if (unknown.length) throw new RequestError(400, "bad_fields", "Unknown social link type.");
    const checked = normalizeSocials(body.socials);
    if (checked.hasErrors) throw new RequestError(400, "bad_fields", Object.values(checked.errors)[0]);
    socials = checked.links;
  }
  let json;
  try {
    json = buildMetadataJson({ name, symbol, description, imageUri, imageMime, socials });
  } catch (err) {
    throw new RequestError(400, "bad_fields", err.message);
  }
  return { bytes: new TextEncoder().encode(JSON.stringify(json)), mime: "application/json", filename: `${safeName(symbol, "token")}.json` };
}

// ---------- Pinata ----------
// Errors from the provider are reduced to a status category. The provider's reply body is never forwarded or logged.
async function pin({ bytes, mime, filename }, jwt, fetchImpl) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mime }), filename);
  form.append("pinataMetadata", JSON.stringify({ name: filename }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(PINATA_ENDPOINT, { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form, signal: controller.signal });
  } catch (err) {
    throw new RequestError(504, "upstream_unreachable", err?.name === "AbortError" ? "The storage provider took too long to answer. Try again." : "Couldn't reach the storage provider. Try again.");
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 401 || response.status === 403) throw new RequestError(502, "upstream_auth", "The site's storage key was rejected. The site owner needs to check it.");
  if (response.status === 429) throw new RequestError(503, "upstream_rate_limit", "The storage provider is busy. Wait a minute and try again.");
  if (!response.ok) throw new RequestError(502, "upstream_error", `The storage provider refused the upload (status ${response.status}).`);
  let result;
  try {
    result = await response.json();
  } catch {
    throw new RequestError(502, "upstream_bad_reply", "The storage provider's reply couldn't be read.");
  }
  if (!isCid(result?.IpfsHash)) throw new RequestError(502, "upstream_bad_reply", "The storage provider didn't return a valid content ID.");
  return result.IpfsHash;
}

// ---------- handler ----------
const send = (res, status, payload, headers = {}) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(payload));
};
const fail = (res, e) => send(res, e.status, { error: { code: e.code, message: e.message } });

export function createHandler({ env = process.env, fetchImpl = globalThis.fetch, limiter = createLimiter(), logger = console } = {}) {
  return async function handler(req, res) {
    try {
      const jwt = String(env.PINATA_JWT || "").trim();
      if (req.method === "GET") return send(res, 200, { configured: Boolean(jwt) });
      if (req.method !== "POST") return send(res, 405, { error: { code: "method", message: "Use POST." } }, { Allow: "GET, POST" });

      if (!originAllowed(req.headers)) throw new RequestError(403, "origin", "This request isn't allowed from here.");
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) throw new RequestError(415, "content_type", "Send JSON.");
      const length = Number(req.headers["content-length"] || 0);
      if (length > MAX_BODY_CHARS) throw new RequestError(413, "too_large", "That upload is too large.");
      if (!jwt) throw new RequestError(503, "not_configured", "Logo and metadata storage isn't set up on this site.");

      const gate = limiter(visitorId(req.headers));
      if (!gate.ok) return send(res, 429, { error: { code: "rate_limited", message: "Too many uploads. Wait a few minutes and try again." } }, { "Retry-After": String(gate.retryAfterSec) });

      let body;
      try {
        body = req.body; // Vercel parses JSON lazily and throws on malformed input
      } catch {
        throw new RequestError(400, "bad_body", "The request couldn't be read.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError(400, "bad_body", "The request couldn't be read.");
      if (JSON.stringify(body).length > MAX_BODY_CHARS) throw new RequestError(413, "too_large", "That upload is too large.");
      let file;
      if (body.kind === "image") file = parseImageRequest(body);
      else if (body.kind === "json") file = parseJsonRequest(body);
      else throw new RequestError(400, "bad_kind", "Unknown upload type.");

      const cid = await pin(file, jwt, fetchImpl);
      return send(res, 200, { cid });
    } catch (err) {
      if (err instanceof RequestError) return fail(res, err);
      // Unexpected: log the error TYPE only (never the message, which could contain request data), reply generically.
      logger.error?.("upload-metadata unexpected error:", err?.name || "Error");
      return send(res, 500, { error: { code: "internal", message: "Something went wrong. Try again." } });
    }
  };
}
