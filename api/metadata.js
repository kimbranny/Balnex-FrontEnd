// Vercel serverless route: stores token metadata (logo + JSON) on IPFS through Pinata.
// The Pinata key lives ONLY in this function's environment (PINATA_JWT, not a VITE_ variable), so
// it never reaches the browser bundle.
//   GET  /api/metadata  -> { configured: boolean }
//   POST /api/metadata  -> { uri, imageUri }
// Abuse limits: same-origin only, size caps, magic-byte image check, best-effort per-IP rate limit.
import { buildMetadataJson, decodeImageDataUrl, MAX_URI_BYTES, validateMetadataFields } from "../src/lib/offchainMetadata.js";

const PINATA = "https://api.pinata.cloud";
const hits = new Map(); // ip -> timestamps (per warm instance; best effort, not a guarantee)
const LIMIT = 6;
const WINDOW_MS = 10 * 60 * 1000;

function rateLimited(ip, now = Date.now()) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > LIMIT;
}

function sameOrigin(req) {
  const host = req.headers.host;
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function pin(path, init, jwt) {
  const res = await fetch(`${PINATA}${path}`, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${jwt}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Storage provider returned HTTP ${res.status}.`);
  const json = await res.json();
  if (!json.IpfsHash) throw new Error("Storage provider returned no content ID.");
  return json.IpfsHash;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const jwt = process.env.PINATA_JWT;
  const gateway = (process.env.PINATA_GATEWAY || "https://gateway.pinata.cloud/ipfs").replace(/\/+$/, "");

  if (req.method === "GET") return res.status(200).json({ configured: Boolean(jwt) });
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  if (!jwt) return res.status(503).json({ error: "Metadata storage isn't configured on this deployment." });
  if (!sameOrigin(req)) return res.status(403).json({ error: "Requests must come from the BALNEX site." });
  const ip = String(req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  if (rateLimited(ip)) return res.status(429).json({ error: "Too many uploads. Please wait a few minutes." });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const fields = validateMetadataFields(body);
    let imageUri = "";
    if (body.image) {
      const { bytes, type } = decodeImageDataUrl(body.image);
      const form = new FormData();
      form.append("file", new Blob([bytes], { type }), `${fields.symbol || "token"}-logo`);
      const cid = await pin("/pinning/pinFileToIPFS", { method: "POST", body: form }, jwt);
      imageUri = `${gateway}/${cid}`;
    }
    const json = buildMetadataJson(fields, imageUri);
    const cid = await pin(
      "/pinning/pinJSONToIPFS",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinataContent: json, pinataMetadata: { name: `${fields.symbol}-metadata` } }),
      },
      jwt
    );
    const uri = `${gateway}/${cid}`;
    if (new TextEncoder().encode(uri).length > MAX_URI_BYTES) throw new Error("The metadata link is too long for on-chain storage. Use a shorter gateway.");
    return res.status(200).json({ uri, imageUri });
  } catch (err) {
    const message = err?.message || "Upload failed.";
    return res.status(/valid|must|smaller|at most|Enter|empty|link/i.test(message) ? 400 : 502).json({ error: message });
  }
}
