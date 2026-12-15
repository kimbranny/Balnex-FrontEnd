// REAL installed @solana/web3.js + rpc-websockets + uuid, NO network (the one Devnet "read" is a fake fetch), no Redis, no wallet, no transaction.
// Issue: POST /api/lifecycle-lock answered "internal error" on Vercel because loading @solana/web3.js through CommonJS reached
// rpc-websockets/dist/index.cjs, which require()d an ESM-only uuid (ERR_REQUIRE_ESM). Plain Node ESM takes web3.js's ESM build and never
// touches that path, so this suite checks BOTH: the CommonJS route (what Vercel ran) with require(esm) switched off, and a genuine ESM import.
//
// CI must never skip this: when the dependencies are missing and BALNEX_REQUIRE_UI_TESTS=1 (or CI is set) it FAILS instead of printing SKIPPED.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { makeRunner } from "./load.mjs";

const t = makeRunner();
const mustRun = process.env.BALNEX_REQUIRE_UI_TESTS === "1" || process.env.CI === "true" || process.env.CI === "1";
const req = createRequire(path.join(process.cwd(), "package.json"));
let installed = true;
try {
  req.resolve("@solana/web3.js");
  req.resolve("rpc-websockets");
} catch {
  installed = false;
}
if (!installed) {
  if (!mustRun) {
    console.log("SKIPPED lifecycleAuditImport: @solana/web3.js is not installed here (CI runs it, and a missing install is a failure there)");
    process.exit(0);
  }
  t.ok("@solana/web3.js and rpc-websockets are installed (this suite may not be skipped in CI)", false, "run npm ci first");
  t.done("lifecycleAuditImport (REAL)");
  process.exit();
}

// Known-good values computed independently of this code (same ones tests/lifecycleAuditReal.test.mjs uses).
const PROG = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"; // Raydium CPMM, Devnet
const AUTHORITY = "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq";
const POOL_A = "38aqRsYsWMHXJf9GmwtCmiG7iD62tR9pbEHEkrS6AuUG";
const LP_A = "4n9udir3R1TVWXR3SkBdSGEdUyS7TFzMtLKYi4axyuXb";

// Vercel's runtime refused require() of an ES module (cause unverified); a child with that feature off reproduces the condition.
const STRICT_FLAG = "--no-experimental-require-module";
const strictArgs = process.allowedNodeEnvironmentFlags.has(STRICT_FLAG) ? [STRICT_FLAG] : [];
const child = (args) => {
  const r = spawnSync(process.execPath, [...strictArgs, ...args], { encoding: "utf8", cwd: process.cwd(), timeout: 120000, env: { ...process.env, NODE_OPTIONS: "" } });
  return { status: r.status, out: String(r.stdout || "").trim(), err: String(r.stderr || "").slice(0, 600) };
};

// ---- 1. the Vercel route: web3.js loaded with require() (-> rpc-websockets/dist/index.cjs -> require("uuid")), require(esm) off ----
{ const r = child(["-e", `const { PublicKey } = require("@solana/web3.js");
console.log(PublicKey.findProgramAddressSync([Buffer.from("vault_and_lp_mint_auth_seed")], new PublicKey(${JSON.stringify(PROG)}))[0].toBase58());`]);
  t.ok("require('@solana/web3.js') works from CommonJS with require(esm) OFF (was ERR_REQUIRE_ESM on Vercel) and derives the CPMM authority", r.status === 0 && r.out === AUTHORITY, `exit ${r.status} out=${r.out} err=${r.err}`); }

// ---- 2. genuine ESM import of the module the server loads on demand ----
const auditUrl = pathToFileURL(path.resolve("src/lib/lifecycleAudit.js")).href;
{ const audit = await import(auditUrl);
  t.ok("ESM import('src/lib/lifecycleAudit.js') succeeds and exports defaultDerive", typeof audit.defaultDerive === "function");
  t.ok("...which derives the CPMM authority", audit.defaultDerive(["vault_and_lp_mint_auth_seed"], PROG) === AUTHORITY);
  t.ok("...and the LP mint for a known pool", audit.defaultDerive(["pool_lp_mint", { pk: POOL_A }], PROG) === LP_A); }
{ const r = child(["--input-type=module", "-e", `const m = await import(${JSON.stringify(auditUrl)});
console.log(m.defaultDerive(["pool_lp_mint", { pk: ${JSON.stringify(POOL_A)} }], ${JSON.stringify(PROG)}));`]);
  t.ok("the same ESM import also works in a child with require(esm) OFF", r.status === 0 && r.out === LP_A, `exit ${r.status} out=${r.out} err=${r.err}`); }

// ---- 3. the failing code path itself: createChain().pool() runs the dynamic import, then reads the pool (fake fetch: no account) ----
const lockUrl = pathToFileURL(path.resolve("server/lifecycleLock.js")).href;
const poolProbe = `const { createChain } = await import(${JSON.stringify(lockUrl)});
const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ result: { value: null } }) });
const r = await createChain({ fetchImpl }).pool(${JSON.stringify(POOL_A)});
console.log(JSON.stringify({ ok: r.ok, reason: r.reason, kind: r.kind ?? null }));`;
{ const r = child(["--input-type=module", "-e", poolProbe]);
  let answer = null;
  try { answer = JSON.parse(r.out.split("\n").pop()); } catch { answer = null; }
  t.ok("createChain().pool() gets past the dynamic import: 'not_found' (a verdict), NOT 'unreadable'/'internal'", r.status === 0 && answer?.reason === "not_found" && answer?.kind === null, `exit ${r.status} out=${r.out} err=${r.err}`); }

// ---- 4. every uuid function rpc-websockets itself uses exists in the uuid it will load ----
{ const main = req.resolve("rpc-websockets"); // the CommonJS entry (what require() loads)
  const source = fs.readFileSync(main, "utf8");
  const uuid = createRequire(main)("uuid");
  const names = new Set();
  for (const m of source.matchAll(/(?:var|const|let)\s+([\w$]+)\s*=\s*(?:\w+\()?require\(["']uuid["']\)/g)) {
    const alias = m[1].replace(/\$/g, "\\$");
    for (const u of source.matchAll(new RegExp(`${alias}\\.(\\w+)`, "g"))) names.add(u[1]);
  }
  for (const m of source.matchAll(/\{([^}]*)\}\s*=\s*require\(["']uuid["']\)/g)) for (const part of m[1].split(",")) if (part.trim()) names.add(part.split(":")[0].trim());
  if (names.size === 0) console.log("NOTE: could not detect which uuid functions rpc-websockets uses (bundle shape differs); not asserted");
  for (const name of names) t.ok(`rpc-websockets uses uuid.${name}, and the installed uuid provides it`, typeof uuid[name] === "function", `uuid exports: ${Object.keys(uuid).join(",")}`); }

t.done("lifecycleAuditImport (REAL)");
