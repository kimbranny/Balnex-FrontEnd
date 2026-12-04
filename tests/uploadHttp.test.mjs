// Real HTTP round trips through Node's own http server, undici fetch, FormData and Blob (no hand-made req/res objects).
// A small adapter plays the part of Vercel's Node helper (it parses a JSON body into req.body, which is what the
// function expects), and a local fake "Pinata" server receives the real multipart upload. This checks the runtime
// plumbing the unit tests fake: headers, content length, multipart encoding, timeouts, and that the key only ever goes
// to the provider as a Bearer header.
// NOT Vercel: it doesn't show Vercel's bundling, routing, env injection or limits. NOT Pinata: the provider is fake.
import http from "node:http";
import { makeRunner } from "./load.mjs";

const S = await import(new URL("../server/uploadMetadata.js", import.meta.url).href);
const t = makeRunner();
const SECRET = "eyJHTTP.TEST.KEY-not-real";
const CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const readAll = (req) => new Promise((resolve) => { const parts = []; req.on("data", (c) => parts.push(c)); req.on("end", () => resolve(Buffer.concat(parts))); });

// fake provider
const seen = [];
let providerMode = "ok";
const provider = http.createServer(async (req, res) => {
  const body = await readAll(req);
  seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body });
  if (providerMode === "hang") return; // never answers
  res.setHeader("Content-Type", "application/json");
  if (providerMode === "401") { res.statusCode = 401; return res.end(JSON.stringify({ error: SECRET })); }
  res.end(JSON.stringify({ IpfsHash: CID }));
});
const providerPort = await listen(provider);
const redirectFetch = (url, init) => fetch(`http://127.0.0.1:${providerPort}/pinning/pinFileToIPFS`, init);

// adapter in front of the real handler (like Vercel's helper: parse JSON into req.body)
const logs = [];
const handler = S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl: redirectFetch, limiter: S.createLimiter({ perVisitor: 5, global: 100 }), logger: { error: (...a) => logs.push(a.join(" ")) } });
const app = http.createServer(async (req, res) => {
  const raw = await readAll(req);
  let parsed; let bad = false;
  if (/json/.test(req.headers["content-type"] || "") && raw.length) { try { parsed = JSON.parse(raw.toString("utf8")); } catch { bad = true; } }
  Object.defineProperty(req, "body", { get() { if (bad) throw new Error("Invalid JSON"); return parsed; } });
  await handler(req, res);
});
const port = await listen(app);
const base = `http://127.0.0.1:${port}`;
const origin = `http://127.0.0.1:${port}`; // Origin and Host agree, like a same-origin browser request
const post = (body, headers = {}, raw) => fetch(`${base}/api/upload-metadata`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: raw ?? JSON.stringify(body) });

{ const r = await fetch(`${base}/api/upload-metadata`);
  const text = await r.text();
  t.ok("GET over real HTTP: 200 JSON { configured: true }, no key in the reply", r.status === 200 && /application\/json/.test(r.headers.get("content-type")) && JSON.parse(text).configured === true && !text.includes(SECRET) && r.headers.get("cache-control") === "no-store"); }
{ seen.length = 0;
  const r = await post({ kind: "image", mime: "image/png", filename: "MOON.png", data: Buffer.from(PNG).toString("base64") });
  const j = await r.json(); const p = seen[0];
  t.ok("image POST over real HTTP returns { cid }", r.status === 200 && j.cid === CID && Object.keys(j).join() === "cid");
  t.ok("the provider got a real multipart/form-data upload with Bearer auth to the Pinata path", p.method === "POST" && p.url === "/pinning/pinFileToIPFS" && p.auth === `Bearer ${SECRET}` && /^multipart\/form-data; boundary=/.test(p.type));
  const text = p.body.toString("latin1");
  t.ok("the multipart body carries the file name, content type and the exact image bytes", /name="file"; filename="MOON\.png"/.test(text) && /Content-Type: image\/png/.test(text) && p.body.includes(Buffer.from(PNG)) && /name="pinataMetadata"/.test(text)); }
{ seen.length = 0;
  const r = await post({ kind: "json", name: "Moon Dog", symbol: "MOONDOG", description: "d", imageUri: `https://ipfs.io/ipfs/${CID}`, imageMime: "image/png" });
  const text = seen[0].body.toString("utf8");
  t.ok("metadata POST: the provider receives the server-built JSON file", r.status === 200 && /filename="MOONDOG\.json"/.test(text) && /"name":"Moon Dog"/.test(text) && /"image":"https:\/\/ipfs\.io\/ipfs\//.test(text)); }
{ const before = seen.length;
  const bad = await post({ kind: "image" }, { Origin: "http://evil.example" });
  const wrongType = await post(null, { "Content-Type": "text/plain" }, "hello");
  const badJson = await post(null, {}, "{not json");
  const big = await post(null, {}, JSON.stringify({ kind: "image", mime: "image/png", data: "A".repeat(S.MAX_BODY_CHARS + 10) }));
  t.ok("over real HTTP: foreign Origin 403, wrong content type 415, malformed JSON 400, oversized body 413", bad.status === 403 && wrongType.status === 415 && badJson.status === 400 && big.status === 413);
  t.ok("none of those reached the provider", seen.length === before); }
{ const r = await fetch(`${base}/api/upload-metadata`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
  t.ok("a cross-site preflight gets no CORS permission (405, no Access-Control-Allow-* headers)", r.status === 405 && ![...r.headers.keys()].some((k) => k.startsWith("access-control-allow"))); }
{ providerMode = "401";
  const r = await post({ kind: "image", mime: "image/png", filename: "a.png", data: Buffer.from(PNG).toString("base64") }, { "x-vercel-forwarded-for": "7.7.7.7" });
  const text = await r.text();
  t.ok("provider 401 whose reply contains the key: client gets a generic 502, key not echoed", r.status === 502 && !text.includes(SECRET) && JSON.parse(text).error.code === "upstream_auth");
  providerMode = "ok"; }
{ const sawAll = [];
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push((await post({ kind: "image", mime: "image/png", filename: "a.png", data: Buffer.from(PNG).toString("base64") }, { "x-vercel-forwarded-for": "8.8.8.8" })).status);
  t.ok("rate limit over real HTTP: 5 allowed then 429 for that visitor; another visitor still served", statuses.join() === "200,200,200,200,200,429,429" && (await post({ kind: "image", mime: "image/png", filename: "a.png", data: Buffer.from(PNG).toString("base64") }, { "x-vercel-forwarded-for": "9.9.9.9" })).status === 200, statuses.join()); void sawAll; }
t.ok("nothing the server logged contains the key", logs.every((l) => !l.includes(SECRET)));

// timeout: a provider that never answers is cut off by the server (shortened here only to keep the test fast)
{ providerMode = "hang";
  const quick = http.createServer(async (req, res) => { Object.defineProperty(req, "body", { value: JSON.parse((await readAll(req)).toString()) }); await S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl: (u, init) => { const c = new AbortController(); setTimeout(() => c.abort(), 300); return redirectFetch(u, { ...init, signal: c.signal }); }, limiter: S.createLimiter(), logger: { error() {} } })(req, res); });
  const qp = await listen(quick);
  const r = await fetch(`http://127.0.0.1:${qp}/api/upload-metadata`, { method: "POST", headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${qp}` }, body: JSON.stringify({ kind: "image", mime: "image/png", filename: "a.png", data: Buffer.from(PNG).toString("base64") }) });
  const j = await r.json();
  t.ok("a provider that never answers yields a 504 'took too long' (abort path), not a hang", r.status === 504 && j.error.code === "upstream_unreachable");
  quick.close(); providerMode = "ok"; }
t.ok("the UPSTREAM_TIMEOUT_MS used in production is under 10 seconds", S.UPSTREAM_TIMEOUT_MS < 10000);

app.close(); provider.close(); provider.closeAllConnections?.();
process.exitCode = t.done("uploadHttp (real local HTTP, fake provider; not Vercel, not Pinata)") ? 1 : process.exitCode;
setTimeout(() => process.exit(process.exitCode || 0), 50);
