// MOCKED / STATIC (no network, no Redis, no wallet, no transaction). The server log line written when the Vercel function cannot load
// the address-derivation module (src/lib/lifecycleAudit.js): it must carry the error's name, code and a short message, must be one
// line, must never include a secret-looking value, and the surrounding behaviour (import mechanism, fail-closed answer) is unchanged.
import fs from "node:fs";
import { makeRunner } from "./load.mjs";
import { describeLoadError } from "../server/lifecycleLock.js";
const t = makeRunner();
const source = fs.readFileSync("server/lifecycleLock.js", "utf8");

// ---- a REAL failed dynamic import: the code Node reports is captured ----
{ let err = null;
  try { await import("../src/lib/balnex-missing-module.js"); } catch (e) { err = e; }
  const line = describeLoadError(err);
  t.ok("a real failed import is captured with its name", err !== null && /^name=Error\b/.test(line), line);
  t.ok("...its code (ERR_MODULE_NOT_FOUND)", /\bcode=ERR_MODULE_NOT_FOUND\b/.test(line), line);
  t.ok("...and a message naming what could not be found (normal file names are NOT masked)", /message=.*balnex-missing-module\.js/.test(line), line); }
{ const line = describeLoadError(new Error("Cannot find package 'bigint-buffer' imported from file:///var/task/server/lifecycleLock.js"));
  t.ok("package names and file: paths stay readable (they are what the diagnosis needs)", /'bigint-buffer'/.test(line) && /file:\/\/\/var\/task\/server\/lifecycleLock\.js/.test(line), line); }

// ---- shape: always name, code and message, on ONE line ----
{ const err = Object.assign(new TypeError("first line\nsecond line\n    at stack frame"), { code: "ERR_X" });
  const line = describeLoadError(err);
  t.ok("name, code and message are all present", /^name=TypeError code=ERR_X message=first line second line/.test(line), line);
  t.ok("the output is a single line (no newlines, whitespace collapsed)", !/[\r\n]/.test(line) && !/ {2}/.test(line), JSON.stringify(line)); }
{ const line = describeLoadError(new Error("plain"));
  t.ok("a missing code is shown as 'none', never blank", /code=none\b/.test(line), line); }

// ---- truncation ----
{ const line = describeLoadError(new Error("lorem ipsum ".repeat(1000)));
  t.ok("a long message is truncated (default 300 characters)", line.length < 400 && /message=lorem ipsum/.test(line), `length ${line.length}`);
  const short = describeLoadError(new Error("lorem ipsum ".repeat(1000)), 20);
  t.ok("the limit is configurable", /message=.{1,20}$/.test(short) && short.length < 80, short); }

// ---- secrets: URLs and long token-like strings are masked, even if a message echoes one ----
{ const secretUrl = "https://devnet.helius-rpc.com/?api-key=0123abcd-SECRET-0123abcd";
  const token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEf";
  const line = describeLoadError(new Error(`Cannot reach ${secretUrl} using ${token} for rediss://default:hunter2@eu1-x.upstash.io:6379`));
  t.ok("URLs are masked (no host, key or credentials survive)", !/helius|api-key|SECRET|upstash|hunter2|rediss/.test(line.replace(/\[url\]/g, "")) && /\[url\]/.test(line), line);
  t.ok("long token-like strings are masked", !line.includes(token) && /\[redacted\]/.test(line), line); }
{ const secret = "balnex-test-secret-value-that-must-never-be-logged-0123456789";
  process.env.BALNEX_TEST_ONLY_SECRET = secret;
  const line = describeLoadError(new Error("module not found"));
  delete process.env.BALNEX_TEST_ONLY_SECRET;
  t.ok("environment variables never appear in the line", !line.includes(secret), line); }

// ---- odd inputs never throw ----
for (const [label, value] of [["undefined", undefined], ["null", null], ["a string", "boom"], ["a plain object", { a: 1 }], ["an object with no prototype", Object.create(null)]]) {
  let line = null, threw = false;
  try { line = describeLoadError(value); } catch { threw = true; }
  t.ok(`a thrown ${label} is described without throwing`, !threw && /^name=\S+ code=\S+ message=/.test(line), String(line)); }

// ---- wiring: logging changed, behaviour did not ----
{ const helper = source.match(/export function describeLoadError[\s\S]*?\n}\n/)?.[0] || "";
  t.ok("the formatter reads nothing from the environment", helper.length > 0 && !/process\.env|\benv\b/.test(helper)); }
{ const block = source.match(/await import\("\.\.\/src\/lib\/lifecycleAudit\.js"\)[^\n]*\n\s*\} catch \(err\) \{([\s\S]*?)\n\s*\}\n/)?.[1] || "";
  t.ok("the import is still the same on-demand dynamic import of lifecycleAudit.js", /await import\("\.\.\/src\/lib\/lifecycleAudit\.js"\)/.test(source) && /\(\{ defaultDerive \} = await import/.test(source));
  t.ok("the catch block logs through describeLoadError and touches no environment variable", /describeLoadError\(err\)/.test(block) && !/process\.env/.test(block), block);
  t.ok("the answer is unchanged: still fails closed as unreadable / internal with the same detail", /return \{ ok: false, reason: "unreadable", detail: "address derivation unavailable", kind: "internal" \};/.test(block), block); }

t.done("loadFailureLog (MOCKED / STATIC)");
