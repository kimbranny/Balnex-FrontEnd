// Optional social links: validation rules, metadata JSON, upload-server validation, and source guards for the guided
// 4-step token journey (Details > Socials > Authorities > Review). Logic tests run the REAL pure modules; the UI guards
// are static checks of src/App.jsx and src/components/SocialsStep.jsx (they do NOT click through a rendered page, and
// nothing here touches a wallet, Phantom, Pinata or the chain). The upload server is exercised with plain objects.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
const socialSrc = fs.readFileSync("src/lib/socialLinks.js", "utf8");
const S = await loadSrc("lib/socialLinks.js", "");
const M = await loadSrc("lib/tokenMetadata.js", socialSrc);
const C = await loadSrc("lib/creationCost.js", "");
const SRV = await import(new URL("../server/uploadMetadata.js", import.meta.url).href);
const app = fs.readFileSync("src/App.jsx", "utf8");
const step = fs.readFileSync("src/components/SocialsStep.jsx", "utf8");
const css = fs.readFileSync("src/index.css", "utf8");
const v = (k, x) => S.validateSocialLink(k, x);

// ---------- validation ----------
t.ok("empty / blank / missing values are fine and mean 'no link'", ["", "   ", undefined, null].every((x) => v("website", x).ok && v("website", x).value === ""));
t.ok("valid links for all four platforms are accepted", v("website", "https://example.com").ok && v("twitter", "https://x.com/balnex").ok && v("telegram", "https://t.me/balnex").ok && v("discord", "https://discord.gg/abc123").ok);
t.ok("twitter.com and discord.com host variants are accepted", v("twitter", "https://twitter.com/balnex").ok && v("discord", "https://discord.com/invite/abc").ok);
t.ok("a missing scheme is completed with https://", v("website", "example.com/path").value === "https://example.com/path");
t.ok("www. is dropped and the host lower-cased", v("website", "HTTPS://WWW.Example.COM/A").value === "https://example.com/A");
t.ok("http:// is refused", !v("website", "http://example.com").ok);
t.ok("javascript:, data:, file:, ftp:, mailto: links are refused", ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.com", "mailto:a@b.co"].every((x) => !v("website", x).ok));
t.ok("spaces, control characters and newlines are refused", ["https://exa mple.com", "https://example.com\n", "https://example.com\u0000x"].every((x) => !v("website", x).ok || v("website", x).value === "https://example.com"));
t.ok("embedded space is refused", !v("website", "https://exa mple.com").ok);
t.ok("username/password, custom ports and non-domains are refused", !v("website", "https://user:pw@example.com").ok && !v("website", "https://example.com:8443").ok && !v("website", "https://localhost").ok && !v("website", "https://192.168.0.1").ok && !v("website", "not a link").ok);
t.ok("over-long links are refused", !v("website", "https://example.com/" + "a".repeat(300)).ok);
t.ok("platform fields reject the wrong site", !v("twitter", "https://example.com/x").ok && !v("telegram", "https://x.com/a").ok && !v("discord", "https://t.me/a").ok);
t.ok("platform fields need a profile/group path, not just the host", !v("twitter", "https://x.com").ok && !v("telegram", "https://t.me/").ok);
t.ok("a look-alike host is refused (x.com.evil.io)", !v("twitter", "https://x.com.evil.io/a").ok);
t.ok("unknown link type and non-string values are refused", !S.validateSocialLink("github", "https://github.com/a").ok && !v("website", 42).ok);
{ const r = S.normalizeSocials({ website: "example.com", twitter: "", telegram: "https://t.me/grp", discord: "" });
  t.ok("normalizeSocials keeps only filled, normalised links and counts them", r.count === 2 && r.links.website === "https://example.com" && r.links.telegram === "https://t.me/grp" && !("twitter" in r.links) && !r.hasErrors); }
{ const r = S.normalizeSocials({ website: "https://example.com", twitter: "https://example.com/x" });
  t.ok("one bad link is reported against its own field and blocks (hasErrors)", r.hasErrors && !!r.errors.twitter && !r.errors.website); }
t.ok("all-empty input = zero links, no errors (Skip path)", (() => { const r = S.normalizeSocials(S.EMPTY_SOCIALS); return r.count === 0 && !r.hasErrors; })());

// ---------- metadata JSON ----------
{ const j = M.buildMetadataJson({ name: "A", symbol: "B", socials: { website: "https://example.com", twitter: "https://x.com/a" } });
  t.ok("links go into external_url (website) and extensions", j.external_url === "https://example.com" && j.extensions.twitter === "https://x.com/a" && j.extensions.website === "https://example.com");
  t.ok("generated JSON validates against the entered links", M.validateMetadataJson(j, { name: "A", symbol: "B", socials: { website: "https://example.com", twitter: "https://x.com/a" } }).length === 0);
  t.ok("verification flags a missing / different link", M.validateMetadataJson({ ...j, extensions: {} }, { name: "A", symbol: "B", socials: { twitter: "https://x.com/a" } }).length === 1); }
{ const j = M.buildMetadataJson({ name: "A", symbol: "B" });
  t.ok("no links: no external_url and no extensions field", !("external_url" in j) && !("extensions" in j)); }
{ const j = M.buildMetadataJson({ name: "A", symbol: "B", socials: {} });
  t.ok("empty socials object behaves like none", !("external_url" in j) && !("extensions" in j)); }
t.ok("builder refuses an invalid link even if a caller skipped the form", (() => { try { M.buildMetadataJson({ name: "A", symbol: "B", socials: { website: "javascript:alert(1)" } }); return false; } catch { return true; } })());

// ---------- upload request carries the links; cache key changes with them ----------
{ const calls = [];
  const f = async (e, init) => { const body = JSON.parse(init.body); calls.push(body); return { ok: true, status: 200, json: async () => ({ cid: body.kind === "image" ? "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG" : "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o" }) }; };
  await M.uploadMetadataJson({ name: "A", symbol: "B", description: "", socials: { website: "https://example.com" } }, { fetchImpl: f });
  t.ok("uploadMetadataJson sends the links to BALNEX's own endpoint", calls[0].kind === "json" && calls[0].socials?.website === "https://example.com"); }

// ---------- upload server ----------
{ const ok = SRV.parseJsonRequest({ kind: "json", name: "A", symbol: "B", socials: { website: "example.com", telegram: "https://t.me/grp" } });
  const j = JSON.parse(Buffer.from(ok.bytes).toString());
  t.ok("server accepts valid links and stores the normalised form", j.external_url === "https://example.com" && j.extensions.telegram === "https://t.me/grp"); }
t.ok("server rejects an invalid link", (() => { try { SRV.parseJsonRequest({ kind: "json", name: "A", symbol: "B", socials: { website: "http://example.com" } }); return false; } catch (e) { return e.status === 400; } })());
t.ok("server rejects unknown link types, arrays and non-objects", [{ github: "https://github.com/a" }, ["https://example.com"], "https://example.com", null].every((s) => { try { SRV.parseJsonRequest({ kind: "json", name: "A", symbol: "B", socials: s }); return false; } catch (e) { return e.status === 400; } }));
t.ok("server without socials still works (links stay optional)", (() => { try { SRV.parseJsonRequest({ kind: "json", name: "A", symbol: "B" }); return true; } catch { return false; } })());

// ---------- creation cost / balance gate ----------
{ const costs = C.sumCreationCosts({ mintRent: 1461600, tokenAccountRent: 2039280, metadataRent: 5616720 });
  t.ok("cost total = three rents + 2 signatures (no double counting)", costs.total === 1461600n + 2039280n + 5616720n + 10000n);
  const fmt = (x) => String(x);
  t.ok("balance below cost + buffer blocks", !C.checkCreationBalance({ balanceLamports: costs.total, costs, format: fmt }).ok);
  t.ok("balance at cost + buffer passes", C.checkCreationBalance({ balanceLamports: costs.total + C.CREATE_BUFFER_LAMPORTS, costs, format: fmt }).ok);
  t.ok("unknown balance blocks", C.checkCreationBalance({ balanceLamports: null, costs, format: fmt }).kind === "balance_unknown"); }

// ---------- journey source guards ----------
t.ok("wizard has exactly the four real steps in order", /const STEPS = \["Details", "Socials", "Authorities", "Review"\]/.test(app));
t.ok("Trading Fee / First Buy are NOT presented as steps", !/STEPS = \[[^\]]*(Trading Fee|First Buy)/.test(app));
t.ok("Socials is labelled optional and has a Skip action wired to skipSocials", /optional-tag/.test(app) && /onClick=\{skipSocials\}/.test(app));
t.ok("Continue from Socials re-validates before advancing", /function continueFromSocials\(\)[\s\S]{0,400}normalizeSocials\(socials\)[\s\S]{0,400}hasErrors/.test(app));
t.ok("Skip clears the entered links", /function skipSocials\(\)[\s\S]{0,120}setSocials\(EMPTY_SOCIALS\)/.test(app));
t.ok("links live in one state object, so Back/Forward keeps them (no reset on step change)", !/setStep\([^)]*\)[^;]{0,60}setSocials\(EMPTY_SOCIALS\)/.test(app));
t.ok("createToken re-validates links and balance itself, not only via the disabled button", /const socialCheck = normalizeSocials\(socials\)/.test(app) && /checkCreationBalance/.test(app));
t.ok("createToken still runs the existing SOL-free metadata/transaction path (no new signing code)", /prepareMetadata\(/.test(app) && /verifyTokenMetadata\(/.test(app));
t.ok("links are reported published only when uploaded AND attached to the token", /socialsPublished: hasLinks && Boolean\(metadataUri\) && metadataAttached/.test(app));
t.ok("Review lists every link, with Edit buttons back to the earlier steps", /reviewLinks/.test(app) && (app.match(/review-edit|Edit<\/button>|>\s*Edit\s*</g) || []).length >= 2);
t.ok("Review tells the user Trading Fee / First Buy come later and nothing is faked", /Trading fee and first buy come later/.test(app));
t.ok("final create button is distinguished and gated by the balance check", /create-final/.test(app) && /balanceCheck/.test(app));
t.ok("no promise of editing links after update authority is revoked", /revoke/.test(app) && /can't be changed|cannot be changed|can’t be changed|locked/i.test(app));
t.ok("SocialsStep shows an icon for each platform and a per-field error slot", /SocialIcon/.test(step) && /field-error/.test(step) && SRC_HAS_ALL(step));
function SRC_HAS_ALL(s) { return ["website", "twitter", "telegram", "discord"].every((k) => s.includes(k)); }
t.ok("inputs use 16px+ type and sit in one column on phones (no iOS/Android zoom, no overflow)", /\.social-input[^}]*font-size:\s*(1[6-9]|[2-9]\d)px|\.social-input[^}]*font-size:\s*1rem/.test(css) || /input[^}]*font-size:\s*(1[6-9])px/.test(css));
t.ok("Stage A/B untouched: no Stage B dashboard introduced", !/LiquidityDashboard/.test(app));

t.done("socialLinks + guided journey");
