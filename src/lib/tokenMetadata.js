// Permanent token metadata: image + JSON upload (IPFS, via Pinata's documented REST API), the Metaplex
// off-chain JSON, and post-creation verification. Nothing here signs or sends a Solana transaction.
//
// Standard: Metaplex Token Metadata. The on-chain metadata account (created in the same transaction as the
// mint) stores name, symbol and a URI; the URI points to JSON {name, symbol, description, image, properties}.
// This is what Phantom and explorers read. BALNEX creates classic SPL Token mints only; Token-2022 uses a
// different (native metadata extension) mechanism and is not produced or touched here.
//
// Storage: Pinata IPFS pinning, done by BALNEX's own serverless function (/api/upload-metadata, server/uploadMetadata.js).
// The browser never holds a Pinata key: it sends the image / text fields to that endpoint and gets back a content ID.
// IPFS is content-addressed, so the URI never changes; the content stays available only while it is pinned (the
// provider account stays active). That is durable, but it is not Arweave-style pay-once permanence, and this file
// does not claim otherwise.

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_URI_BYTES = 200;
export const MAX_DESCRIPTION_CHARS = 500;
export const UPLOAD_ENDPOINT = "/api/upload-metadata";
const CACHE_KEY = "balnex:metadata-uploads:v1";
const enc = new TextEncoder();

// ---------- images ----------
// Detects the real format from the file's first bytes. The declared MIME type is not trusted.
export function detectImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const tag = (o, s) => [...s].every((c, i) => bytes[o + i] === c.charCodeAt(0));
  if (tag(0, "RIFF") && tag(8, "WEBP")) return "image/webp";
  return null;
}

// "data:image/png;base64,...." -> { mime, bytes }. Throws on anything else.
export function dataUrlToImage(dataUrl) {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ""));
  if (!match) throw new Error("The logo isn't a readable image.");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return { mime: match[1].toLowerCase(), bytes };
}

// Returns an error message, or "" when the image is acceptable.
export function validateImage({ mime, bytes }) {
  if (!IMAGE_TYPES.includes(mime)) return "Please use a PNG, JPG or WEBP image.";
  if (!bytes || bytes.length === 0) return "The logo file is empty.";
  if (bytes.length > MAX_IMAGE_BYTES) return "Please choose an image smaller than 2MB.";
  const real = detectImageType(bytes);
  if (!real) return "That file isn't a valid PNG, JPG or WEBP image.";
  if (real !== mime) return `The file says it is ${mime} but its contents are ${real}. Please re-export the image.`;
  return "";
}

// ---------- metadata JSON ----------
export const isCid = (value) => /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$/.test(String(value || ""));

export function gatewayUrl(gateway, cid) {
  if (!isCid(cid)) throw new Error("The storage provider returned an invalid content ID.");
  const base = String(gateway || "").endsWith("/") ? gateway : `${gateway}/`;
  if (!/^https:\/\//.test(base)) throw new Error("The IPFS gateway must be an https:// URL.");
  return `${base}${cid}`;
}

import { normalizeSocials, SOCIAL_KEYS } from "./socialLinks.js";

// Metaplex fungible-token JSON. `image` is required for a logo; properties.files mirrors it for wallets that read it.
export function buildMetadataJson({ name, symbol, description = "", imageUri = "", imageMime = "", socials }) {
  if (!String(name || "").trim()) throw new Error("A token name is required for metadata.");
  if (!String(symbol || "").trim()) throw new Error("A token symbol is required for metadata.");
  if (description.length > MAX_DESCRIPTION_CHARS) throw new Error(`The description can be at most ${MAX_DESCRIPTION_CHARS} characters.`);
  if (imageUri && !/^https:\/\//.test(imageUri)) throw new Error("The image address must be an https:// URL.");
  const json = { name: String(name).trim(), symbol: String(symbol).trim(), description: description.trim() };
  if (imageUri) {
    json.image = imageUri;
    json.properties = { files: [{ uri: imageUri, type: imageMime || "image/png" }], category: "image" };
  }
  if (socials && typeof socials === "object" && Object.keys(socials).length > 0) {
    // Re-validated here so no caller (browser or server) can publish a link that fails the shared rules.
    const checked = normalizeSocials(socials);
    if (checked.hasErrors) throw new Error(Object.values(checked.errors)[0]);
    if (checked.count > 0) {
      if (checked.links.website) json.external_url = checked.links.website;
      json.extensions = { ...checked.links };
    }
  }
  return json;
}

// Problems with fetched or generated metadata JSON (empty list = fine). `expected`: { name, symbol, image? }.
export function validateMetadataJson(json, expected = {}) {
  const problems = [];
  if (!json || typeof json !== "object" || Array.isArray(json)) return ["The metadata isn't a JSON object."];
  if (typeof json.name !== "string" || !json.name) problems.push("The metadata has no name.");
  if (typeof json.symbol !== "string" || !json.symbol) problems.push("The metadata has no symbol.");
  if (json.image !== undefined && !/^https?:\/\//.test(String(json.image))) problems.push("The metadata image isn't a web address.");
  if (expected.name !== undefined && json.name !== expected.name) problems.push("The metadata name doesn't match the token.");
  if (expected.symbol !== undefined && json.symbol !== expected.symbol) problems.push("The metadata symbol doesn't match the token.");
  if (expected.image && json.image !== expected.image) problems.push("The metadata image doesn't match the uploaded logo.");
  if (expected.socials) {
    for (const key of SOCIAL_KEYS) {
      if (expected.socials[key] && json.extensions?.[key] !== expected.socials[key]) problems.push(`The metadata doesn't contain the ${key} link that was entered.`);
    }
  }
  return problems;
}

// ---------- upload ----------
export class UploadError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "UploadError";
    this.kind = kind; // "auth" | "rate_limit" | "rejected" | "network" | "bad_response" | "not_configured"
  }
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Asks the server whether uploads are set up. "ready" | "off" (the endpoint is missing or says it isn't configured) |
// "unknown" (couldn't reach it). Never reveals anything about the key.
export async function checkStorage({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(UPLOAD_ENDPOINT, { method: "GET", signal: controller?.signal });
    if (!res.ok) return "off";
    const body = await res.json().catch(() => null);
    return body && body.configured === true ? "ready" : "off";
  } catch {
    return "unknown";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Sends one upload request to BALNEX's server and returns the content ID it pinned. `payload` is the request body.
async function callUpload(payload, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetchImpl(UPLOAD_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: controller?.signal });
  } catch (err) {
    throw new UploadError("network", err?.name === "AbortError" ? "The upload timed out. Check your connection and try again." : "Couldn't reach the upload service. Check your connection and try again.");
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    // handled below
  }
  if (!response.ok) {
    const code = body?.error?.code;
    const message = typeof body?.error?.message === "string" ? body.error.message : "";
    if (code === "not_configured") throw new UploadError("not_configured", "Logo and metadata storage isn't set up on this site.");
    if (code === "rate_limited" || code === "upstream_rate_limit" || response.status === 429) throw new UploadError("rate_limit", message || "Too many uploads right now. Wait a few minutes and try again.");
    if (code === "upstream_auth") throw new UploadError("auth", message || "The site's storage key was rejected. The site owner needs to check it.");
    if (response.status === 404) throw new UploadError("not_configured", "Logo and metadata storage isn't available on this site.");
    throw new UploadError("rejected", message || `The upload was refused (status ${response.status}).`);
  }
  if (!isCid(body?.cid)) throw new UploadError("bad_response", "The upload service didn't return a valid content ID.");
  return body.cid;
}

export const uploadImage = ({ bytes, mime, filename }, opts) => callUpload({ kind: "image", mime, filename, data: bytesToBase64(bytes) }, opts);
export const uploadMetadataJson = ({ name, symbol, description, imageUri, imageMime, socials }, opts) => callUpload({ kind: "json", name, symbol, description, imageUri: imageUri || undefined, imageMime: imageMime || undefined, socials: socials && Object.keys(socials).length ? socials : undefined }, opts);

// ---------- upload cache (recovery) ----------
// Remembers what was already uploaded for identical inputs, so a retry after a failed transaction reuses it
// instead of pinning again. Keyed by a hash of the image bytes and the text fields.
const cacheRead = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};
const cacheWrite = (all) => {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(all));
  } catch {
    // Without storage a retry simply uploads again.
  }
};
export const getCachedUpload = (key) => cacheRead()[key] || null;
export const saveCachedUpload = (key, patch) => cacheWrite({ ...cacheRead(), [key]: { ...(cacheRead()[key] || {}), ...patch, updatedAt: Date.now() } });
export const markUploadUsed = (key, mint) => saveCachedUpload(key, { usedBy: mint });

export async function sha256Hex(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Uploads the logo (if any) and the metadata JSON, returning the URI to store on-chain.
//   config: { gateway }    input: { image (data URL | null), name, symbol, description }
// Throws an Error (UploadError for provider problems) with a message safe to show. Already-uploaded parts are
// cached, so retrying after a failure never re-uploads them.
export async function prepareMetadata({ image, name, symbol, description = "", socials = {} }, config, { fetchImpl, onProgress = () => {} } = {}) {
  let img = null;
  if (image) {
    img = dataUrlToImage(image);
    const problem = validateImage(img);
    if (problem) throw new Error(problem);
  }
  // The logo is cached by its own bytes (so editing the text doesn't re-pin it); the JSON by logo + text.
  const imageKey = img ? `img:${await sha256Hex([img.bytes])}` : "";
  const key = await sha256Hex([img ? img.bytes : new Uint8Array(0), enc.encode(JSON.stringify([name, symbol, description, socials]))]);
  const cached = getCachedUpload(key);
  if (cached?.metadataUri) return { uri: cached.metadataUri, imageUri: cached.imageUri || "", cacheKey: key, reused: true };

  let imageUri = (imageKey && getCachedUpload(imageKey)?.imageUri) || "";
  if (img && !imageUri) {
    onProgress("Uploading your logo…");
    const ext = img.mime === "image/png" ? "png" : img.mime === "image/webp" ? "webp" : "jpg";
    const cid = await uploadImage({ bytes: img.bytes, mime: img.mime, filename: `${String(symbol).replace(/[^A-Za-z0-9_-]/g, "") || "logo"}.${ext}` }, { fetchImpl });
    imageUri = gatewayUrl(config.gateway, cid);
    saveCachedUpload(imageKey, { imageUri });
  }
  const json = buildMetadataJson({ name, symbol, description, imageUri, imageMime: img?.mime, socials });
  const problems = validateMetadataJson(json, { name: String(name).trim(), symbol: String(symbol).trim(), image: imageUri || undefined, socials: json.extensions });
  if (problems.length) throw new Error(problems.join(" "));

  onProgress("Saving your token details…");
  // The server builds and pins the JSON itself from these fields; `json` above is what it should produce.
  const cid = await uploadMetadataJson({ name: json.name, symbol: json.symbol, description: json.description, imageUri, imageMime: img?.mime, socials: json.extensions }, { fetchImpl });
  const uri = gatewayUrl(config.gateway, cid);
  if (enc.encode(uri).length > MAX_URI_BYTES) throw new Error("The metadata address is too long for on-chain storage. Use a shorter IPFS gateway address.");
  saveCachedUpload(key, { metadataUri: uri, imageUri });
  return { uri, imageUri, cacheKey: key, reused: false };
}

// ---------- verification ----------
// Checks the metadata account on-chain, then the JSON the URI points to. Never throws; never reports success it
// didn't see. States: verified | onchain_only (account is right, JSON not reachable/readable yet) | mismatch |
// missing | unsupported | unavailable (RPC problem).
export async function verifyTokenMetadata({ mint, expected }, { readMetadata, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  let onChain;
  try {
    onChain = await readMetadata(mint);
  } catch (err) {
    return { state: "unavailable", problems: [`Couldn't read the metadata account right now (${err?.message || err}).`] };
  }
  if (onChain.status === "none") return { state: "missing", problems: ["No metadata account exists for this token."] };
  if (onChain.status !== "ok") return { state: "unsupported", problems: [onChain.reason || "The metadata account isn't a standard Metaplex account."] };

  const problems = [];
  if (onChain.name !== expected.name) problems.push(`On-chain name is "${onChain.name}", expected "${expected.name}".`);
  if (onChain.symbol !== expected.symbol) problems.push(`On-chain symbol is "${onChain.symbol}", expected "${expected.symbol}".`);
  if ((onChain.uri || "") !== (expected.uri || "")) problems.push("The on-chain URI doesn't match the uploaded metadata.");
  if (expected.isMutable !== undefined && onChain.isMutable !== expected.isMutable) {
    problems.push(expected.isMutable ? "The metadata is locked, but it was supposed to stay editable." : "The metadata is still editable, but it was supposed to be locked.");
  }
  if (problems.length) return { state: "mismatch", problems, uri: onChain.uri };
  if (!expected.uri) return { state: "verified", uri: "", problems: [], note: "Name and symbol verified on-chain. No logo or URI was stored." };

  // Off-chain side: the JSON must be reachable and consistent with the token.
  let json;
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(expected.uri, { signal: controller?.signal });
      if (!res.ok) throw new Error(`status ${res.status}`);
      json = await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    return { state: "onchain_only", uri: onChain.uri, problems: [`The on-chain record is correct, but the metadata file couldn't be fetched yet (${err?.message || err}). New IPFS content can take a few minutes to appear on a gateway.`] };
  }
  const jsonProblems = validateMetadataJson(json, { name: expected.name, symbol: expected.symbol, image: expected.image, socials: expected.socials });
  if (jsonProblems.length) return { state: "mismatch", problems: jsonProblems, uri: onChain.uri };
  return { state: "verified", uri: onChain.uri, problems: [] };
}

// If the metadata instruction can't be included (for example the network can't simulate it), the token may
// only be created without metadata when that can still be fixed later. Revoking the mint authority is permanent,
// and Token Metadata can only be created by the mint authority, so that combination would leave the token without
// a name or logo forever. Returns a message to stop with ("" = safe to continue without metadata).
export function metadataDropProblem({ mintAuthority }) {
  return mintAuthority === "revoke"
    ? "On-chain metadata couldn't be attached on this network. Because you chose to revoke the mint authority, which can't be undone and is needed to add metadata later, nothing was sent. Keep the mint authority for now (you can revoke it later in My Tokens), or try again."
    : "";
}
