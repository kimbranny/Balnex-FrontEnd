// Token metadata + logo upload tests (browser side). ALL MOCKED: a fake `fetch` plays BALNEX's own upload endpoint
// (/api/upload-metadata) and a fake readMetadata plays the chain. They test BALNEX's logic (validation, request shape,
// caching/retry, verification verdicts) and that no storage key is involved in the browser. They do NOT show that the
// endpoint works on Vercel, that Pinata accepts the request, that a gateway serves the file, or that Phantom displays
// the logo. Those need a deployed function with PINATA_JWT set and a real Devnet token. The endpoint itself is tested
// (also mocked) in tests/uploadServer.test.mjs.
import { loadSrc, makeRunner, storage } from "./load.mjs";

const M = await loadSrc("lib/tokenMetadata.js", "");
const t = makeRunner();

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const WEBP = Uint8Array.from([...Buffer.from("RIFF"), 1, 0, 0, 0, ...Buffer.from("WEBP"), 0]);
const GIF = Uint8Array.from([...Buffer.from("GIF89a"), 1, 2, 3, 4, 5, 6]);
const url = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
const CID_IMG = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const CID_JSON = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
const GATEWAY = "https://ipfs.io/ipfs/";
const cfg = { gateway: GATEWAY };

// fake upload endpoint: records requests, answers with CIDs in order
function provider(script = []) {
  const calls = [];
  const f = async (endpoint, init) => {
    calls.push({ endpoint, init, body: init?.body ? JSON.parse(init.body) : null });
    const step = script[calls.length - 1] ?? { cid: calls.length === 1 ? CID_IMG : CID_JSON };
    if (step.throw) throw Object.assign(new Error(step.throw), { name: step.name || "Error" });
    const status = step.status || 200;
    return { ok: status < 300, status, json: async () => { if (step.badJson) throw new Error("bad"); return step.body ?? (status < 300 ? { cid: step.cid } : { error: { code: step.code || "x", message: step.message || "" } }); } };
  };
  f.calls = calls;
  return f;
}
const input = (o = {}) => ({ image: url("image/png", PNG), name: "Moon Dog", symbol: "MOONDOG", description: "A dog on the moon", ...o });

// ---------- image validation ----------
t.ok("detects PNG, JPEG and WEBP from their bytes", M.detectImageType(PNG) === "image/png" && M.detectImageType(JPG) === "image/jpeg" && M.detectImageType(WEBP) === "image/webp");
t.ok("GIF and random bytes are not accepted", M.detectImageType(GIF) === null && M.detectImageType(new Uint8Array(20)) === null);
t.ok("valid PNG passes", M.validateImage({ mime: "image/png", bytes: PNG }) === "");
t.ok("invalid image type (gif) is rejected", /PNG, JPG or WEBP/.test(M.validateImage({ mime: "image/gif", bytes: GIF })));
t.ok("a file lying about its type (JPEG bytes labelled PNG) is rejected", /contents are image\/jpeg/.test(M.validateImage({ mime: "image/png", bytes: JPG })));
t.ok("non-image bytes with an image MIME are rejected", /isn't a valid/.test(M.validateImage({ mime: "image/png", bytes: new Uint8Array(40) })));
t.ok("empty file and oversized file are rejected", M.validateImage({ mime: "image/png", bytes: new Uint8Array(0) }) !== "" && /smaller than 2MB/.test(M.validateImage({ mime: "image/png", bytes: Object.assign(new Uint8Array(2 * 1024 * 1024 + 1), PNG) })));
t.ok("malformed data URL is rejected", (() => { try { M.dataUrlToImage("https://example.com/a.png"); return false; } catch { return true; } })());
t.ok("data URL round-trips to the same bytes", (() => { const r = M.dataUrlToImage(url("image/png", PNG)); return r.mime === "image/png" && r.bytes.length === PNG.length && r.bytes.every((b, i) => b === PNG[i]); })());

// ---------- metadata JSON ----------
{ const j = M.buildMetadataJson({ name: " Moon Dog ", symbol: "MOONDOG", description: " hi ", imageUri: GATEWAY + CID_IMG, imageMime: "image/png" });
  t.ok("metadata JSON follows the Metaplex shape (name, symbol, description, image, properties.files)", j.name === "Moon Dog" && j.symbol === "MOONDOG" && j.description === "hi" && j.image === GATEWAY + CID_IMG && j.properties.files[0].uri === j.image && j.properties.files[0].type === "image/png" && j.properties.category === "image");
  t.ok("generated JSON validates against the token", M.validateMetadataJson(j, { name: "Moon Dog", symbol: "MOONDOG", image: j.image }).length === 0); }
t.ok("no image: JSON has no image field", !("image" in M.buildMetadataJson({ name: "A", symbol: "B" })));
t.ok("malformed inputs are rejected: empty name, empty symbol, long description, non-https image", ["name", "symbol", "desc", "img"].every((k) => { try { M.buildMetadataJson({ name: k === "name" ? " " : "A", symbol: k === "symbol" ? "" : "B", description: k === "desc" ? "x".repeat(501) : "", imageUri: k === "img" ? "http://x/y.png" : "" }); return false; } catch { return true; } }));
t.ok("validateMetadataJson flags non-objects, missing fields and mismatches", M.validateMetadataJson(null).length === 1 && M.validateMetadataJson([]).length === 1 && M.validateMetadataJson({}).length === 2 && M.validateMetadataJson({ name: "A", symbol: "B", image: "javascript:alert(1)" }).some((p) => /web address/.test(p)) && M.validateMetadataJson({ name: "A", symbol: "B" }, { name: "X", symbol: "Y", image: "https://i" }).length === 3);
t.ok("gateway URLs need a valid CID and https", M.gatewayUrl(GATEWAY, CID_IMG) === GATEWAY + CID_IMG && M.gatewayUrl("https://g.example/ipfs", CID_IMG) === `https://g.example/ipfs/${CID_IMG}` && (() => { try { M.gatewayUrl(GATEWAY, "not-a-cid"); return false; } catch { return true; } })() && (() => { try { M.gatewayUrl("http://insecure/ipfs/", CID_IMG); return false; } catch { return true; } })());

// ---------- upload request shape + failures (the browser talks only to BALNEX's endpoint) ----------
{ const f = provider(); const cid = await M.uploadImage({ bytes: PNG, mime: "image/png", filename: "logo.png" }, { fetchImpl: f });
  const c = f.calls[0];
  t.ok("image upload: POST JSON to /api/upload-metadata with kind, mime, filename and base64 data", cid === CID_IMG && c.endpoint === "/api/upload-metadata" && c.init.method === "POST" && c.init.headers["Content-Type"] === "application/json" && c.body.kind === "image" && c.body.mime === "image/png" && c.body.filename === "logo.png" && Buffer.from(c.body.data, "base64").equals(Buffer.from(PNG)));
  t.ok("the browser sends no Authorization header and never talks to the storage provider directly", !("Authorization" in c.init.headers) && !/pinata/i.test(c.endpoint)); }
t.ok("bytesToBase64 handles large images (no argument-limit crash)", (() => { const big = new Uint8Array(1.5 * 1024 * 1024).fill(7); return Buffer.from(M.bytesToBase64(big), "base64").equals(Buffer.from(big)); })());
const failure = async (script) => { try { await M.uploadImage({ bytes: PNG, mime: "image/png", filename: "a.png" }, { fetchImpl: provider(script) }); return null; } catch (e) { return e; } };
t.ok("upload failure: endpoint says not configured -> not_configured", (await failure([{ status: 503, code: "not_configured" }]))?.kind === "not_configured");
t.ok("upload failure: missing endpoint (404) -> not_configured", (await failure([{ status: 404, body: null, badJson: true }]))?.kind === "not_configured");
t.ok("upload failure: site key rejected upstream -> auth error, no key text", (await failure([{ status: 502, code: "upstream_auth", message: "The site's storage key was rejected. The site owner needs to check it." }]))?.kind === "auth");
t.ok("upload failure: 429 / rate_limited -> rate limit", (await failure([{ status: 429, code: "rate_limited" }]))?.kind === "rate_limit" && (await failure([{ status: 503, code: "upstream_rate_limit" }]))?.kind === "rate_limit");
t.ok("upload failure: other error shows the server's safe message", /status 500|Try again/.test((await failure([{ status: 500, code: "internal", message: "Something went wrong. Try again." }]))?.message));
t.ok("upload failure: network error -> clear network message", (await failure([{ throw: "fetch failed" }]))?.kind === "network");
t.ok("upload failure: timeout (abort) -> timed-out message", /timed out/.test((await failure([{ throw: "aborted", name: "AbortError" }]))?.message));
t.ok("upload failure: unreadable success reply -> bad_response", (await failure([{ badJson: true }]))?.kind === "bad_response");
t.ok("upload failure: reply without a valid CID is not trusted", (await failure([{ body: { cid: "nope" } }]))?.kind === "bad_response");
t.ok("checkStorage: ready / off / off (404) / unknown (network)", (await M.checkStorage({ fetchImpl: async () => ({ ok: true, json: async () => ({ configured: true }) }) })) === "ready" && (await M.checkStorage({ fetchImpl: async () => ({ ok: true, json: async () => ({ configured: false }) }) })) === "off" && (await M.checkStorage({ fetchImpl: async () => ({ ok: false, status: 404, json: async () => { throw new Error("html"); } }) })) === "off" && (await M.checkStorage({ fetchImpl: async () => { throw new Error("offline"); } })) === "unknown");

// ---------- prepareMetadata ----------
{ storage.clear(); const f = provider(); const steps = [];
  const r = await M.prepareMetadata(input(), cfg, { fetchImpl: f, onProgress: (m) => steps.push(m) });
  t.ok("prepare uploads the image, then the metadata JSON, and returns the JSON's gateway URL", f.calls.length === 2 && r.uri === GATEWAY + CID_JSON && r.imageUri === GATEWAY + CID_IMG && r.reused === false);
  t.ok("progress is reported for each stage", steps.length === 2 && /logo/.test(steps[0]) && /details/.test(steps[1]));
  const sent = f.calls[1].body;
  t.ok("the metadata request carries kind json, name, symbol, description and the image URI (the server builds the file)", sent.kind === "json" && sent.name === "Moon Dog" && sent.symbol === "MOONDOG" && sent.description === "A dog on the moon" && sent.imageUri === GATEWAY + CID_IMG && sent.imageMime === "image/png");
  t.ok("the URI fits the on-chain limit", new TextEncoder().encode(r.uri).length <= M.MAX_URI_BYTES); }
{ storage.clear(); const f = provider();
  await M.prepareMetadata(input(), cfg, { fetchImpl: f });
  const again = await M.prepareMetadata(input(), cfg, { fetchImpl: f });
  t.ok("retry/recovery: identical inputs reuse the earlier upload (no second pin)", f.calls.length === 2 && again.reused === true && again.uri === GATEWAY + CID_JSON);
  const other = await M.prepareMetadata(input({ description: "different" }), cfg, { fetchImpl: f });
  t.ok("changed inputs are uploaded again, but the already-uploaded logo is not", other.reused === false && f.calls.length === 3 && other.imageUri === GATEWAY + CID_IMG); }
{ storage.clear(); const f = provider([{ cid: CID_IMG }, { status: 500, code: "upstream_error", message: "The storage provider refused the upload (status 502)." }, { cid: CID_JSON }]);
  let first = null; try { await M.prepareMetadata(input(), cfg, { fetchImpl: f }); } catch (e) { first = e; }
  t.ok("image uploaded but JSON upload failed: error is reported, nothing is silently skipped", first && /refused the upload/.test(first.message));
  const retry = await M.prepareMetadata(input(), cfg, { fetchImpl: f });
  t.ok("retry after that failure re-uploads only the JSON (logo reused)", f.calls.length === 3 && retry.uri === GATEWAY + CID_JSON); }
{ storage.clear(); const f = provider();
  const bad = [input({ image: url("image/png", GIF) }), input({ image: url("image/gif", GIF) }), input({ image: "garbage" })];
  const outcomes = []; for (const b of bad) { try { await M.prepareMetadata(b, cfg, { fetchImpl: f }); outcomes.push("ok"); } catch { outcomes.push("rejected"); } }
  t.ok("invalid images are rejected before any upload", outcomes.every((o) => o === "rejected") && f.calls.length === 0); }
{ storage.clear(); const f = provider(); const r = await M.prepareMetadata(input({ image: null }), cfg, { fetchImpl: f });
  t.ok("no logo: only the JSON is uploaded", f.calls.length === 1 && r.imageUri === ""); }
{ storage.clear(); const f = provider();
  let err = null; try { await M.prepareMetadata(input(), { gateway: "https://" + "a".repeat(190) + "/ipfs/" }, { fetchImpl: f }); } catch (e) { err = e; }
  t.ok("a URI over the 200-byte on-chain limit is refused before it can break the transaction", err && /too long/.test(err.message)); }
{ storage.clear(); await M.prepareMetadata(input(), cfg, { fetchImpl: provider() });
  const key = Object.keys(JSON.parse(localStorage.getItem("balnex:metadata-uploads:v1"))).find((k) => !k.startsWith("img:"));
  M.markUploadUsed(key, "MINT1");
  t.ok("a used upload is marked with its mint", M.getCachedUpload(key).usedBy === "MINT1");
  t.ok("the upload cache holds only URIs (no key exists in the browser)", !/jwt|bearer|authorization/i.test(localStorage.getItem("balnex:metadata-uploads:v1"))); }

// ---------- on-chain + URI verification ----------
const URI = GATEWAY + CID_JSON;
const onChain = (o = {}) => async () => ({ status: "ok", name: "Moon Dog", symbol: "MOONDOG", uri: URI, isMutable: true, ...o });
const jsonFetch = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 404, json: async () => body });
const goodJson = { name: "Moon Dog", symbol: "MOONDOG", description: "d", image: GATEWAY + CID_IMG };
const exp = (o = {}) => ({ name: "Moon Dog", symbol: "MOONDOG", uri: URI, image: GATEWAY + CID_IMG, isMutable: true, ...o });
t.ok("verified: account and fetched JSON both match", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: jsonFetch(goodJson) })).state === "verified");
t.ok("URI mismatch on-chain is reported (not verified)", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain({ uri: "https://evil/x.json" }), fetchImpl: jsonFetch(goodJson) })).state === "mismatch");
t.ok("name/symbol mismatch on-chain is reported", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain({ symbol: "OTHER" }), fetchImpl: jsonFetch(goodJson) })).state === "mismatch");
t.ok("mutability mismatch is reported (locked when it should be editable, and the reverse)", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain({ isMutable: false }), fetchImpl: jsonFetch(goodJson) })).state === "mismatch" && (await M.verifyTokenMetadata({ mint: "M", expected: exp({ isMutable: false }) }, { readMetadata: onChain({ isMutable: true }), fetchImpl: jsonFetch(goodJson) })).state === "mismatch");
t.ok("metadata transaction failure: no metadata account -> missing, never verified", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: async () => ({ status: "none" }), fetchImpl: jsonFetch(goodJson) })).state === "missing");
t.ok("a non-Metaplex account is 'unsupported'", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: async () => ({ status: "unsupported", reason: "x" }), fetchImpl: jsonFetch(goodJson) })).state === "unsupported");
t.ok("RPC failure reading the account is 'unavailable', not a verdict", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: async () => { throw new Error("rpc down"); }, fetchImpl: jsonFetch(goodJson) })).state === "unavailable");
{ const r = await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: jsonFetch({}, false) });
  t.ok("account right but file unreachable (404): 'onchain_only', not claimed verified", r.state === "onchain_only" && /couldn't be fetched/.test(r.problems[0])); }
t.ok("file fetch network failure: 'onchain_only'", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: async () => { throw new Error("blocked by CORS"); } })).state === "onchain_only");
t.ok("fetched JSON with the wrong image or wrong name is a mismatch", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: jsonFetch({ ...goodJson, image: "https://other/x.png" }) })).state === "mismatch" && (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: jsonFetch({ ...goodJson, name: "Other" }) })).state === "mismatch");
t.ok("fetched JSON that is malformed is a mismatch", (await M.verifyTokenMetadata({ mint: "M", expected: exp() }, { readMetadata: onChain(), fetchImpl: jsonFetch("just text") })).state === "mismatch");
{ let fetched = 0; const r = await M.verifyTokenMetadata({ mint: "M", expected: { name: "Moon Dog", symbol: "MOONDOG", uri: "", isMutable: true } }, { readMetadata: onChain({ uri: "" }), fetchImpl: async () => { fetched++; return {}; } });
  t.ok("no URI expected: name/symbol verified on-chain with a note that no logo was stored, no fetch", r.state === "verified" && /No logo/.test(r.note) && fetched === 0); }

process.exit(t.done("tokenMetadata (mocked provider and chain)") ? 1 : 0);
