import { loadSrc, makeRunner } from "./load.mjs";

const R = await loadSrc("lib/router.js");
const T = await loadSrc("tools/registry.js");
const t = makeRunner();

const key = (r) => `${r.page}|${r.tool}`;

// --- parseHash: main pages ---------------------------------------------------------------
t.ok("empty hash -> create", key(R.parseHash("")) === "create|null");
t.ok("undefined hash -> create", key(R.parseHash(undefined)) === "create|null");
for (const page of R.MAIN_PAGES) {
  t.ok(`#/${page} -> ${page}`, key(R.parseHash(`#/${page}`)) === `${page}|null`);
}
t.ok("legacy #tools (no slash)", key(R.parseHash("#tools")) === "tools|null");
t.ok("case-insensitive", key(R.parseHash("#/Liquidity")) === "liquidity|null");
t.ok("trailing slash", key(R.parseHash("#/tokens/")) === "tokens|null");
t.ok("query string ignored", key(R.parseHash("#/trending?x=1")) === "trending|null");
t.ok("unknown page -> create", key(R.parseHash("#/nope")) === "create|null");
t.ok("extra segments ignored on main page", key(R.parseHash("#/create/extra")) === "create|null");

// --- parseHash: tools --------------------------------------------------------------------
t.ok("#/tools -> dashboard", key(R.parseHash("#/tools")) === "tools|null");
for (const slug of R.TOOL_SLUGS) {
  t.ok(`#/tools/${slug}`, key(R.parseHash(`#/tools/${slug}`)) === `tools|${slug}`);
}
t.ok("unknown tool slug -> dashboard", key(R.parseHash("#/tools/nope")) === "tools|null");
t.ok("tool slug alone is not a route", key(R.parseHash("#/swap")) === "create|null");

// --- buildHash ---------------------------------------------------------------------------
t.ok("build main page", R.buildHash("help") === "#/help");
t.ok("build tools dashboard", R.buildHash("tools") === "#/tools");
t.ok("build tool page", R.buildHash("tools", "swap") === "#/tools/swap");
t.ok("tool ignored on non-tools page", R.buildHash("create", "swap") === "#/create");
t.ok("unknown tool -> dashboard", R.buildHash("tools", "nope") === "#/tools");
t.ok("unknown page -> create", R.buildHash("nope") === "#/create");

// --- round trip --------------------------------------------------------------------------
const everyHash = [
  ...R.MAIN_PAGES.map((p) => R.buildHash(p)),
  R.buildHash("tools"),
  ...R.TOOL_SLUGS.map((s) => R.buildHash("tools", s)),
];
t.ok(
  "every route round-trips (build -> parse -> build)",
  everyHash.every((h) => R.parseHash(h).canonical === h),
  everyHash.join(","),
);

// --- resolveRoute (refresh / deep link / back-forward behaviour) -------------------------
{
  const first = R.resolveRoute("#/tools/reclaim");
  t.ok("deep link resolves to tool page", key(first.route) === "tools|reclaim" && first.rewrite === null);

  const same = R.resolveRoute("#/tools/reclaim", first.route);
  t.ok("unchanged route reuses previous object (no re-render)", same.route === first.route);

  const changed = R.resolveRoute("#/help", first.route);
  t.ok("changed route returns new object", changed.route !== first.route && key(changed.route) === "help|null");

  const empty = R.resolveRoute("");
  t.ok("empty hash: create, URL left clean", key(empty.route) === "create|null" && empty.rewrite === null);

  const junk = R.resolveRoute("#/nope");
  t.ok("junk hash: rewritten to #/create", key(junk.route) === "create|null" && junk.rewrite === "#/create");

  const sloppy = R.resolveRoute("#/Tools/");
  t.ok("sloppy hash: rewritten to #/tools", key(sloppy.route) === "tools|null" && sloppy.rewrite === "#/tools");

  const badTool = R.resolveRoute("#/tools/nope");
  t.ok("bad tool slug: rewritten to #/tools", badTool.rewrite === "#/tools");
}

// --- registry ----------------------------------------------------------------------------
t.ok("six tools", T.TOOLS.length === 6);
t.ok("slugs unique", new Set(T.TOOLS.map((x) => x.slug)).size === T.TOOLS.length);
t.ok(
  "registry slugs match router TOOL_SLUGS (same order)",
  JSON.stringify(T.TOOLS.map((x) => x.slug)) === JSON.stringify(R.TOOL_SLUGS),
);
t.ok(
  "every tool has title, icon and summary",
  T.TOOLS.every((x) => x.title && x.icon && x.summary),
);
t.ok(
  "only built tools are beta; the rest stay coming-soon",
  T.TOOLS.filter((x) => x.status === "beta").map((x) => x.slug).join(",") === "reclaim" &&
    T.TOOLS.filter((x) => x.slug !== "reclaim").every((x) => x.status === "coming-soon"),
);
t.ok("no tool is labelled fully live before on-chain testing", T.TOOLS.every((x) => ["beta", "coming-soon"].includes(x.status)));
t.ok(
  "every tool status has a label and a short label",
  T.TOOLS.every((x) => T.statusLabel(x.status) !== "Unavailable" && T.statusShortLabel(x.status) !== "Unavailable"),
);
t.ok("beta label says it is untested on-chain", T.statusLabel("beta").includes("untested on-chain"));
t.ok("isAvailable: beta yes, coming-soon no", T.isAvailable({ status: "beta" }) && !T.isAvailable({ status: "coming-soon" }));
t.ok("unknown status label is not 'live'", T.statusLabel("nope") === "Unavailable");
t.ok("getTool finds by slug", T.getTool("swap")?.title === "Swap");
t.ok("getTool unknown -> null", T.getTool("nope") === null);
t.ok("service fee is 0 SOL", T.SERVICE_FEE_SOL === 0);

process.exit(t.done("router + tools registry") ? 1 : 0);
