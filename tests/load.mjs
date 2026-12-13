// Loads a src module in plain Node (no bundler): the config import is replaced with constants
// and a fake localStorage is installed. Pure-logic modules only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
export const storage = store;

let n = 0;
export async function loadSrc(file, prelude = "") {
  const src = fs.readFileSync(path.resolve("src", file), "utf8");
  // Modules that report to the global lifecycle lock get a recording stub (globalThis.__lockReports) unless the prelude or the
  // module itself defines reportLock, so no test ever reaches a real network.
  const stub = /\breportLock\(/.test(src) && !/function reportLock|reportLock\s*=/.test(src + prelude)
    ? "const reportLock = (...a) => { (globalThis.__lockReports ||= []).push(a); return Promise.resolve({ ok: true }); };\n" : "";
  // Modules that use the transaction-activity signal get the real (dependency-free) implementation; its state lives on globalThis,
  // so every loaded copy shares one counter exactly like the real app.
  const usesActivity = /\b(beginTxActivity|isTxActive|onTxIdle)\(/.test(src) && !/function (beginTxActivity|isTxActive|onTxIdle)/.test(src + prelude);
  const activity = usesActivity ? fs.readFileSync(path.resolve("src/lib/txActivity.js"), "utf8").replace(/^export /gm, "") + "\n" : "";
  const code = activity + stub + prelude + "\n" + src
    .replace(/import\s*\{[^}]*\}\s*from\s*"\.\.\/config";?/g, 'const CLUSTER = "devnet";')
    .replace(/^import .*$/gm, "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "balnex-test-"));
  const out = path.join(dir, `m${n++}.mjs`);
  fs.writeFileSync(out, code);
  return import(pathToFileURL(out).href);
}

export function makeRunner() {
  let pass = 0;
  let fail = 0;
  return {
    ok(name, cond, extra = "") {
      if (cond) pass++;
      else fail++;
      console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + extra}`);
    },
    done(label) {
      console.log(`\n${label}: ${pass} passed, ${fail} failed`);
      // A failing suite must fail the process even when the suite ignores done()'s return value.
      if (fail > 0) process.exitCode = 1;
      return fail;
    },
  };
}
