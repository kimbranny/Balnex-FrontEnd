// Runs every tests/*.test.mjs as its own process and prints an honest summary.
//  - A suite fails if it exits non-zero, reports failed assertions, or reports no assertions at all.
//  - A suite that prints a line starting with "SKIPPED" is counted as SKIPPED, never as passed.
//  - BALNEX_REQUIRE_UI_TESTS=1 (or --require-ui) turns a skipped UI suite into a failure (CI uses this).
//  - Exit code is 1 if anything failed; skipped suites alone don't fail a local run, but are always listed.
// New suites are picked up automatically (any file named *.test.mjs), so one can't be forgotten in a list.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const requireUi = process.env.BALNEX_REQUIRE_UI_TESTS === "1" || process.argv.includes("--require-ui");
const files = fs.readdirSync("tests").filter((f) => f.endsWith(".test.mjs")).sort();
const rows = [];
let passed = 0, failed = 0;

for (const file of files) {
  const res = spawnSync(process.execPath, [`tests/${file}`], { encoding: "utf8", env: { ...process.env, BALNEX_REQUIRE_UI_TESTS: requireUi ? "1" : "0" }, maxBuffer: 64 * 1024 * 1024 });
  const out = `${res.stdout || ""}${res.stderr || ""}`;
  const skipped = /^SKIPPED/m.test(out);
  const counts = [...out.matchAll(/(\d+) passed, (\d+) failed/g)].pop();
  const p = counts ? Number(counts[1]) : 0, f = counts ? Number(counts[2]) : 0;
  let status = "passed";
  if (skipped) status = requireUi ? "FAILED (skipped but required)" : "skipped";
  else if (res.status !== 0) status = `FAILED (exit ${res.status ?? res.signal})`;
  else if (!counts) status = "FAILED (no assertions reported)";
  else if (f > 0) status = "FAILED (assertions failed)";
  else if (p === 0) status = "FAILED (0 assertions)";
  if (status.startsWith("FAILED")) {
    process.stdout.write(`\n----- ${file}: ${status} -----\n${out.split("\n").filter((l) => !l.startsWith("PASS")).join("\n")}\n`);
  }
  if (!skipped) { passed += p; failed += f; }
  rows.push({ file, status, p, f, skipped });
}

const bad = rows.filter((r) => r.status.startsWith("FAILED"));
const skip = rows.filter((r) => r.skipped && !r.status.startsWith("FAILED"));
console.log("\nSuite results");
for (const r of rows) console.log(`  ${r.skipped ? "SKIP" : r.status.startsWith("FAILED") ? "FAIL" : "ok  "}  ${r.file.padEnd(32)} ${r.skipped ? "skipped (0 assertions run)" : `${r.p} passed, ${r.f} failed`}${r.status.startsWith("FAILED") ? `  <- ${r.status}` : ""}`);
console.log(`\n${files.length} suites: ${files.length - bad.length - skip.length} passed, ${bad.length} failed, ${skip.length} skipped`);
console.log(`Assertions: ${passed} passed, ${failed} failed (skipped suites contribute none)`);
if (skip.length) console.log(`SKIPPED, NOT VERIFIED: ${skip.map((r) => r.file).join(", ")} (set BALNEX_REQUIRE_UI_TESTS=1 to make a skip a failure)`);
process.exit(bad.length ? 1 : 0);
