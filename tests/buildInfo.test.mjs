// Footer build identifier: validation of the injected values, and static guards that only the commit hash and branch
// name are ever exposed (no environment dump, no secrets). Does not run a Vercel build; CI's vite build covers that.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
const B = await loadSrc("lib/buildInfo.js", "");
const vite = fs.readFileSync("vite.config.js", "utf8");
const app = fs.readFileSync("src/App.jsx", "utf8");
const sha = "e1706b820a5cde5034011d977f0cbd2d7c359939";

t.ok("a valid commit hash shows as its first 7 characters", B.formatBuild({ sha, ref: "feature/balnex-functional-platform" }).short === "e1706b8");
t.ok("the branch name is kept when it is plain", B.formatBuild({ sha, ref: "feature/balnex-functional-platform" }).ref === "feature/balnex-functional-platform");
t.ok("missing build info shows 'unknown', never undefined", B.formatBuild(null).short === "unknown" && B.formatBuild({}).short === "unknown" && B.getBuild().short === "unknown");
t.ok("a malformed hash or branch (HTML, spaces, secrets-looking text) is dropped, not displayed", (() => { const r = B.formatBuild({ sha: "<script>alert(1)</script>", ref: "a b<c>" }); return r.short === "unknown" && r.ref === ""; })());
t.ok("an over-long branch name is dropped", B.formatBuild({ sha, ref: "a".repeat(200) }).ref === "");
t.ok("vite config injects ONLY the hash and branch (one define, no process.env spread)", /define: \{ __BALNEX_BUILD__: JSON\.stringify\(build\) \}/.test(vite) && /const build = \{\s*sha:[^}]*ref:[^}]*\}/.test(vite) && !/process\.env\s*\)|\.\.\.process\.env|JSON\.stringify\(process\.env/.test(vite));
t.ok("only VERCEL_GIT_COMMIT_SHA and VERCEL_GIT_COMMIT_REF are read from the environment", [...vite.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort().join() === "VERCEL_GIT_COMMIT_REF,VERCEL_GIT_COMMIT_SHA");
t.ok("the footer shows the build identifier", /data-testid="build-id"[\s\S]{0,120}Build \{BUILD\.short\}/.test(app));
process.exit(t.done("buildInfo") ? 1 : 0);
