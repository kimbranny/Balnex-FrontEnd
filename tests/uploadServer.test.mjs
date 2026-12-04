// Tests for the serverless upload endpoint (server/uploadMetadata.js, wrapped by api/upload-metadata.js).
// ALL MOCKED: fake request/response objects and a fake `fetch` standing in for Pinata. They test validation, limits,
// rate limiting, error handling and that the key never leaves the server. They do NOT show that Vercel runs the
// function, that PINATA_JWT is set there, or that Pinata accepts the request: that needs a real deployment.
import fs from "node:fs";
import { makeRunner } from "./load.mjs";

const S = await import(new URL("../server/uploadMetadata.js", import.meta.url).href);
const t = makeRunner();

const SECRET = "eyJSECRET.JWT.VALUE-do-not-leak";
const CID_IMG = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const CID_JSON = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const b64 = (u8) => Buffer.from(u8).toString("base64");
const HOST = "balnex.example";
const goodHeaders = (o = {}) => ({ origin: `https://${HOST}`, host: HOST, "content-type": "application/json", "x-vercel-forwarded-for": "1.2.3.4", ...o });

function call(handler, { method = "POST", headers = goodHeaders(), body } = {}) {
  return new Promise((resolve) => {
    const out = { status: 0, headers: {}, text: "" };
    const res = { statusCode: 200, setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; }, end: (txt) => { out.status = res.statusCode; out.text = txt || ""; try { out.json = JSON.parse(out.text); } catch { out.json = null; } resolve(out); } };
    const req = { method, headers, get body() { if (body instanceof Error) throw body; return body; } };
    handler(req, res);
  });
}
// fake Pinata: records calls, answers from a script
function pinata(script = []) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const step = script[calls.length - 1] ?? { cid: calls.length === 1 ? CID_IMG : CID_JSON };
    if (step.throw) throw Object.assign(new Error(step.throw + " " + SECRET), { name: step.name || "Error" });
    const status = step.status || 200;
    return { ok: status < 300, status, json: async () => { if (step.badJson) throw new Error("x"); return step.body ?? { IpfsHash: step.cid, leak: SECRET }; } };
  };
  f.calls = calls;
  return f;
}
const logs = [];
const logger = { error: (...a) => logs.push(a.join(" ")) };
const mk = (o = {}) => { const fetchImpl = o.fetchImpl || pinata(); return { fetchImpl, handler: S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl, limiter: S.createLimiter({ perVisitor: 1000, global: 1000 }), logger, ...o }) }; };
const imgBody = (o = {}) => ({ kind: "image", mime: "image/png", filename: "MOON.png", data: b64(PNG), ...o });
const jsonBody = (o = {}) => ({ kind: "json", name: "Moon Dog", symbol: "MOONDOG", description: "A dog", imageUri: `https://ipfs.io/ipfs/${CID_IMG}`, imageMime: "image/png", ...o });

// ---------- happy paths ----------
{ const { handler, fetchImpl } = mk();
  const r = await call(handler, { body: imgBody() });
  const c = fetchImpl.calls[0];
  t.ok("image upload: 200 with only the content ID", r.status === 200 && r.json.cid === CID_IMG && Object.keys(r.json).join() === "cid");
  t.ok("server calls Pinata's documented endpoint with Bearer auth and a multipart file", c.url === "https://api.pinata.cloud/pinning/pinFileToIPFS" && c.init.method === "POST" && c.init.headers.Authorization === `Bearer ${SECRET}` && c.init.body.get("file") instanceof Blob && c.init.body.get("file").type === "image/png" && c.init.body.get("file").name === "MOON.png");
  t.ok("the response never contains the key or Pinata's raw reply", !r.text.includes(SECRET) && !r.text.includes("leak"));
  t.ok("responses are not cacheable and not sniffable", r.headers["cache-control"] === "no-store" && r.headers["x-content-type-options"] === "nosniff"); }
{ const { handler, fetchImpl } = mk();
  const r = await call(handler, { body: jsonBody() });
  const file = JSON.parse(await fetchImpl.calls[0].init.body.get("file").text());
  t.ok("json upload: server builds the Metaplex JSON from validated fields", r.status === 200 && r.json.cid === CID_IMG && file.name === "Moon Dog" && file.symbol === "MOONDOG" && file.description === "A dog" && file.image === `https://ipfs.io/ipfs/${CID_IMG}` && file.properties.files[0].type === "image/png");
  const r2 = await call(mk().handler, { body: jsonBody({ imageUri: undefined, imageMime: undefined }) }); t.ok("json without logo is accepted", r2.status === 200); }
{ const { handler, fetchImpl } = mk();
  await call(handler, { body: jsonBody({ extra: "<script>", __proto__x: 1, description: "hi" }) });
  const file = JSON.parse(await fetchImpl.calls[0].init.body.get("file").text());
  t.ok("unknown fields in the request are never copied into the pinned JSON", !("extra" in file) && Object.keys(file).sort().join() === "description,image,name,properties,symbol"); }
{ const r = await call(mk().handler, { method: "GET", headers: {} });
  t.ok("GET reports configured: true without revealing the key", r.status === 200 && r.json.configured === true && !r.text.includes(SECRET));
  const off = S.createHandler({ env: {}, fetchImpl: pinata(), logger });
  const r2 = await call(off, { method: "GET", headers: {} });
  t.ok("GET reports configured: false when PINATA_JWT is unset or blank", r2.json.configured === false && (await call(S.createHandler({ env: { PINATA_JWT: "  " }, logger }), { method: "GET", headers: {} })).json.configured === false); }

// ---------- request rejection ----------
{ const f = pinata();
  const off = S.createHandler({ env: {}, fetchImpl: f, logger });
  const r = await call(off, { body: imgBody() });
  t.ok("no PINATA_JWT: POST is refused with not_configured and nothing is sent upstream", r.status === 503 && r.json.error.code === "not_configured" && f.calls.length === 0); }
{ const { handler, fetchImpl } = mk();
  const outcomes = [];
  outcomes.push((await call(handler, { method: "PUT", body: imgBody() })).status, (await call(handler, { method: "DELETE" })).status);
  t.ok("other methods are refused with 405", outcomes.every((s) => s === 405));
  t.ok("wrong content type is refused (415)", (await call(handler, { headers: goodHeaders({ "content-type": "text/plain" }), body: imgBody() })).status === 415);
  t.ok("missing or foreign Origin is refused (403)", (await call(handler, { headers: goodHeaders({ origin: undefined }), body: imgBody() })).status === 403 && (await call(handler, { headers: goodHeaders({ origin: "https://evil.example" }), body: imgBody() })).status === 403 && (await call(handler, { headers: goodHeaders({ origin: "not a url" }), body: imgBody() })).status === 403);
  t.ok("Origin matching the forwarded host is accepted", (await call(handler, { headers: goodHeaders({ host: "internal", "x-forwarded-host": HOST }), body: imgBody() })).status === 200);
  t.ok("an oversized Content-Length is refused before reading the body (413)", (await call(handler, { headers: goodHeaders({ "content-length": String(S.MAX_BODY_CHARS + 1) }), body: imgBody() })).status === 413);
  t.ok("malformed or non-object bodies are refused (400)", (await call(handler, { body: new Error("bad json") })).status === 400 && (await call(handler, { body: undefined })).status === 400 && (await call(handler, { body: "text" })).status === 400 && (await call(handler, { body: [1] })).status === 400);
  t.ok("unknown upload kind is refused", (await call(handler, { body: { kind: "delete" } })).json.error.code === "bad_kind");
  const before = fetchImpl.calls.length;
  t.ok("nothing rejected above reached the storage provider", before === 1, `calls=${before}`); }

// ---------- image validation ----------
{ const { handler, fetchImpl } = mk();
  const bad = async (o) => (await call(handler, { body: imgBody(o) }));
  t.ok("GIF/unsupported MIME refused", (await bad({ mime: "image/gif" })).status === 400);
  t.ok("a file lying about its type (JPEG bytes labelled PNG) refused", /contents are image\/jpeg/.test((await bad({ data: b64(JPG) })).json.error.message));
  t.ok("non-image bytes with an image MIME refused", (await bad({ data: b64(new Uint8Array(40)) })).status === 400);
  t.ok("empty data refused", (await bad({ data: "" })).status === 413);
  t.ok("not base64 refused", (await bad({ data: "not base64!!" })).status === 400 && (await bad({ data: "abc" })).status === 400);
  const big = new Uint8Array(S.MAX_BODY_CHARS); big.set(PNG);
  const over = await bad({ data: b64(new Uint8Array(2 * 1024 * 1024 + 1).fill(1)) });
  t.ok("an image over 2MB is refused with 413", over.status === 413 && over.json.error.code === "too_large");
  const exact = new Uint8Array(2 * 1024 * 1024); exact.set(PNG);
  t.ok("an image of exactly 2MB is accepted", (await bad({ data: b64(exact) })).status === 200);
  t.ok("filenames are sanitised (no path tricks)", (await (async () => { const f2 = pinata(); await call(mk({ fetchImpl: f2 }).handler, { body: imgBody({ filename: "../../etc/passwd<x>.png" }) }); return f2.calls[0].init.body.get("file").name; })()) === "etcpasswdx.png");
  t.ok("none of the refused images reached the provider", fetchImpl.calls.length === 1, `calls=${fetchImpl.calls.length}`); }

// ---------- metadata field validation ----------
{ const { handler, fetchImpl } = mk();
  const bad = async (o) => (await call(handler, { body: jsonBody(o) }));
  t.ok("empty name / symbol refused", (await bad({ name: "  " })).status === 400 && (await bad({ symbol: "" })).status === 400);
  t.ok("non-text fields refused", (await bad({ name: 5 })).status === 400 && (await bad({ symbol: {} })).status === 400 && (await bad({ description: [] })).status === 400);
  t.ok("name over 32 bytes and symbol over 10 bytes refused (same limits as the chain)", (await bad({ name: "x".repeat(33) })).status === 400 && (await bad({ symbol: "x".repeat(11) })).status === 400 && (await bad({ name: "é".repeat(17) })).status === 400);
  t.ok("description over 500 characters refused", (await bad({ description: "x".repeat(501) })).status === 400);
  t.ok("control characters refused", (await bad({ name: "a\u0000b" })).status === 400 && (await bad({ description: "a\u0007" })).status === 400);
  t.ok("name and symbol must be single-line (tab/line breaks refused); the description may keep line breaks", (await bad({ name: "a\nb" })).status === 400 && (await bad({ symbol: "A\tB" })).status === 400 && (await bad({ name: "a\rb" })).status === 400 && (await bad({ description: "line one\nline two" })).status === 200);
  t.ok("image address must be an https IPFS address", (await bad({ imageUri: "http://ipfs.io/ipfs/" + CID_IMG })).status === 400 && (await bad({ imageUri: "https://evil.example/x.png" })).status === 400 && (await bad({ imageUri: "javascript:alert(1)" })).status === 400 && (await bad({ imageUri: `https://a.b/c d/${CID_IMG}` })).status === 400 && (await bad({ imageUri: "https://" + "a".repeat(200) + "/" + CID_IMG })).status === 400);
  t.ok("none of the invalid metadata reached the provider (only the one valid multi-line description did)", fetchImpl.calls.length === 1, `calls=${fetchImpl.calls.length}`); }

// ---------- provider failures and secrecy ----------
{ const cases = [[{ status: 401 }, 502, "upstream_auth"], [{ status: 403 }, 502, "upstream_auth"], [{ status: 429 }, 503, "upstream_rate_limit"], [{ status: 500 }, 502, "upstream_error"], [{ badJson: true }, 502, "upstream_bad_reply"], [{ body: { IpfsHash: "nope" } }, 502, "upstream_bad_reply"], [{ throw: "boom" }, 504, "upstream_unreachable"], [{ throw: "aborted", name: "AbortError" }, 504, "upstream_unreachable"]];
  for (const [script, status, code] of cases) {
    const r = await call(mk({ fetchImpl: pinata([script]) }).handler, { body: imgBody() });
    t.ok(`provider failure ${JSON.stringify(script).slice(0, 40)} -> ${status} ${code}, key never in the reply`, r.status === status && r.json.error.code === code && !r.text.includes(SECRET)); } }
{ logs.length = 0;
  const r = await call(S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl: async () => { throw Object.assign(new TypeError("never mind " + SECRET), {}); }, limiter: S.createLimiter(), logger }), { body: imgBody() });
  t.ok("a fetch failure whose message contains the key is reported generically", r.status === 504 && !r.text.includes(SECRET));
  const boom = S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl: pinata(), limiter: () => { throw new RangeError("secret " + SECRET); }, logger });
  const r2 = await call(boom, { body: imgBody() });
  t.ok("an unexpected internal error: generic 500, only the error TYPE is logged, never the message or key", r2.status === 500 && r2.json.error.code === "internal" && !r2.text.includes(SECRET) && logs.length === 1 && logs.every((l) => !l.includes(SECRET)) && /RangeError/.test(logs[0])); }

// ---------- rate limiting ----------
{ const limiter = S.createLimiter({ perVisitor: 3, global: 100, windowMs: 1000 });
  const h = S.createHandler({ env: { PINATA_JWT: SECRET }, fetchImpl: pinata(), limiter, logger });
  const statuses = []; for (let i = 0; i < 5; i++) statuses.push((await call(h, { body: imgBody() })).status);
  t.ok("a visitor is limited after their allowance (429)", statuses.join() === "200,200,200,429,429");
  const limited = await call(h, { body: imgBody() });
  t.ok("429 carries Retry-After and a safe message", Number(limited.headers["retry-after"]) >= 1 && limited.json.error.code === "rate_limited");
  const other = await call(h, { headers: goodHeaders({ "x-vercel-forwarded-for": "9.9.9.9" }), body: imgBody() });
  t.ok("another visitor is not affected", other.status === 200); }
{ const lim = S.createLimiter({ perVisitor: 2, global: 100, windowMs: 1000 });
  lim("a", 0); lim("a", 10);
  t.ok("the allowance returns after the window", lim("a", 500).ok === false && lim("a", 1200).ok === true); }
{ const lim = S.createLimiter({ perVisitor: 100, global: 3, windowMs: 1000 });
  t.ok("a global cap applies across visitors", lim("a", 0).ok && lim("b", 1).ok && lim("c", 2).ok && lim("d", 3).ok === false); }
{ const lim = S.createLimiter({ perVisitor: 1, global: 100, windowMs: 1000, maxVisitors: 3 });
  for (let i = 0; i < 20; i++) lim("v" + i, i);
  t.ok("limiter memory is bounded (visitor table is reset past its cap, never grows forever)", lim("late", 21).ok === true); }
t.ok("visitor id comes from Vercel's header first, falls back, and is length-capped", S.visitorId({ "x-vercel-forwarded-for": "1.1.1.1, 2.2.2.2", "x-forwarded-for": "6.6.6.6" }) === "1.1.1.1" && S.visitorId({ "x-forwarded-for": "5.5.5.5" }) === "5.5.5.5" && S.visitorId({}) === "unknown" && S.visitorId({ "x-real-ip": "x".repeat(200) }).length === 64);

// ---------- the key stays out of the browser bundle's sources ----------
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
const code = (f) => fs.readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n"); // comments may name the variable
const srcFiles = walk("src").filter((f) => /\.(jsx?|css)$/.test(f));
t.ok("no frontend source reads a Pinata key (no VITE_PINATA, no PINATA_JWT, no api.pinata.cloud)", srcFiles.every((f) => !/VITE_PINATA|PINATA_JWT|api\.pinata\.cloud/.test(code(f))), srcFiles.filter((f) => /VITE_PINATA|PINATA_JWT|api\.pinata\.cloud/.test(code(f))).join());
t.ok("the server reads the key only from PINATA_JWT at request time (not VITE_*)", /env\.PINATA_JWT/.test(code("server/uploadMetadata.js")) && !/VITE_|import\.meta\.env/.test(code("server/uploadMetadata.js")));
t.ok("the function file is a thin wrapper that exports the handler", /export default createHandler\(\)/.test(fs.readFileSync("api/upload-metadata.js", "utf8")));
t.ok(".env.example no longer offers VITE_PINATA_JWT and documents the server-side PINATA_JWT", !/VITE_PINATA/.test(fs.readFileSync(".env.example", "utf8")) && /^# PINATA_JWT=/m.test(fs.readFileSync(".env.example", "utf8")));

process.exit(t.done("uploadServer (mocked request, response and provider)") ? 1 : 0);
