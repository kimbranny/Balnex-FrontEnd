// STATIC + self-contained fixtures (no network, no node_modules needed, no Redis, no wallet, no transaction).
// Issue: on Vercel, POST /api/lifecycle-lock failed with  ERR_REQUIRE_ESM: require() of ES Module
//   /var/task/node_modules/rpc-websockets/node_modules/uuid/dist-node/index.js from /var/task/node_modules/rpc-websockets/dist/index.cjs
// rpc-websockets 9.3.9 (a CommonJS package that @solana/web3.js loads with require()) declares uuid ^14, and uuid >= 12 is ESM-only.
// 1. A fixture reproduces that failure class in a child Node with require(esm) switched off, and shows a CommonJS-compatible uuid works.
// 2. The lockfile guard fails if rpc-websockets is ever resolved to an ESM-only uuid again, and checks the override stays narrow.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeRunner } from "./load.mjs";
const t = makeRunner();

// Node 22.12+ lets require() load ES modules by default. Vercel's function runtime refused it (cause unverified), so the child runs
// with that feature off. On a Node that doesn't know the flag, require(esm) is unsupported anyway, so no flag is needed.
const STRICT_FLAG = "--no-experimental-require-module";
const strictArgs = process.allowedNodeEnvironmentFlags.has(STRICT_FLAG) ? [STRICT_FLAG] : [];

function fixture(uuidFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "balnex-esmcjs-"));
  const put = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  // A CommonJS package that require()s uuid, exactly like rpc-websockets/dist/index.cjs.
  put("node_modules/fake-rpc/package.json", JSON.stringify({ name: "fake-rpc", version: "9.3.9", main: "index.cjs" }));
  put("node_modules/fake-rpc/index.cjs", 'const { v1 } = require("uuid"); module.exports = { id: () => v1() };\n');
  for (const [rel, content] of Object.entries(uuidFiles)) put(`node_modules/fake-rpc/node_modules/uuid/${rel}`, content);
  put("entry.cjs", 'console.log("LOADED:" + require("fake-rpc").id());\n');
  return root;
}
const run = (root, args = strictArgs) => {
  const r = spawnSync(process.execPath, [...args, path.join(root, "entry.cjs")], { encoding: "utf8", cwd: root });
  return { status: r.status, out: `${r.stdout || ""}`, err: `${r.stderr || ""}` };
};

// ---- 1. reproduction ----
const esmOnly = fixture({
  "package.json": JSON.stringify({ name: "uuid", version: "14.0.3", type: "module", exports: { ".": { node: "./dist-node/index.js", default: "./dist/index.js" } } }),
  "dist-node/index.js": 'export const v1 = () => "esm-only";\n',
});
{ const r = run(esmOnly);
  t.ok("an ESM-only uuid (14.x layout) required from a CommonJS package fails with ERR_REQUIRE_ESM when require(esm) is off", r.status !== 0 && /ERR_REQUIRE_ESM/.test(r.err), `${r.status} ${r.err.slice(0, 300)}`);
  t.ok("...and the message names the require() of an ES Module, as in the Vercel log", /require\(\) of ES Module/.test(r.err), r.err.slice(0, 300)); }
if (process.features?.require_module === true) {
  const r = run(esmOnly, []);
  t.ok("the same layout loads where require(esm) is allowed (why CI on Node 22 stayed green)", r.status === 0 && /LOADED:esm-only/.test(r.out), `${r.status} ${r.err.slice(0, 200)}`); }

const cjsUuid = fixture({
  "package.json": JSON.stringify({ name: "uuid", version: "8.3.2", main: "./dist/index.js" }),
  "dist/index.js": '"use strict"; exports.v1 = () => "cjs";\n',
});
{ const r = run(cjsUuid);
  t.ok("a CommonJS-compatible uuid (8.x layout) loads from the same CommonJS package, even with require(esm) off", r.status === 0 && /LOADED:cjs/.test(r.out), `${r.status} ${r.err.slice(0, 300)}`); }
for (const dir of [esmOnly, cjsUuid]) fs.rmSync(dir, { recursive: true, force: true });

// ---- 2. lockfile + manifest guard ----
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
const major = (v) => Number(String(v).split(".")[0]);
const CJS_LAST_MAJOR = 11; // uuid 12.0.0 "remove CommonJS support"; 11.x and earlier ship a CommonJS build

const rpcPaths = Object.keys(lock.packages).filter((p) => /(^|\/)node_modules\/rpc-websockets$/.test(p));
t.ok("the lockfile contains rpc-websockets", rpcPaths.length > 0);
for (const p of rpcPaths) {
  // Node resolution: the nearest node_modules/uuid walking up from the package, i.e. nested first, then hoisted.
  const nested = lock.packages[`${p}/node_modules/uuid`];
  const hoisted = lock.packages[p.replace(/node_modules\/rpc-websockets$/, "node_modules/uuid")];
  const used = nested || hoisted;
  t.ok(`${p}: resolves a uuid at all`, !!used);
  t.ok(`${p}: the uuid it will require() (${used?.version}) still ships CommonJS (major <= ${CJS_LAST_MAJOR})`, !!used && major(used.version) <= CJS_LAST_MAJOR, `uuid ${used?.version}`); }

const ov = manifest.overrides || {};
t.ok("package.json has ONE override, scoped to rpc-websockets only", JSON.stringify(Object.keys(ov)) === JSON.stringify(["rpc-websockets"]), JSON.stringify(ov));
t.ok("...which pins only its uuid", JSON.stringify(Object.keys(ov["rpc-websockets"] || {})) === JSON.stringify(["uuid"]), JSON.stringify(ov));
{ const spec = ov["rpc-websockets"]?.uuid;
  t.ok("...to one exact, CommonJS-compatible version (no range, no 'latest')", /^\d+\.\d+\.\d+$/.test(String(spec)) && major(spec) <= CJS_LAST_MAJOR, String(spec));
  const resolved = lock.packages["node_modules/rpc-websockets/node_modules/uuid"] || lock.packages["node_modules/uuid"];
  t.ok("...and the lockfile resolves rpc-websockets' uuid to exactly that version", resolved?.version === spec, `${resolved?.version} vs ${spec}`); }
t.ok("no other uuid in the lockfile is ESM-only either (jayson's stays 8.x)", Object.entries(lock.packages).filter(([p]) => /(^|\/)node_modules\/uuid$/.test(p)).every(([, v]) => major(v.version) <= CJS_LAST_MAJOR));

t.done("esmCjsCompat (STATIC / fixtures)");
