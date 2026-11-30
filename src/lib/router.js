// Hash routing for BALNEX. Pure functions only (no React, no window), so they can be unit
// tested in plain Node. The React hook that wires them to the browser is useHashRoute.js.
//
// URL shapes:
//   #/create  #/tokens  #/liquidity  #/trending  #/help
//   #/tools                      Ecosystem Tools dashboard
//   #/tools/<slug>               an individual tool (slugs below)
//
// An empty or unrecognised hash falls back to Create Token, which is where the app has
// always started.

export const MAIN_PAGES = ["create", "tokens", "liquidity", "trending", "help"];

// Keep in sync with src/tools/registry.js (tests/router.test.mjs checks that they match).
export const TOOL_SLUGS = ["reclaim", "burner", "nft", "swap", "send", "revoke"];

export const TOOLS_PAGE = "tools";

export function buildHash(page, tool = null) {
  if (page === TOOLS_PAGE) {
    return TOOL_SLUGS.includes(tool) ? `#/${TOOLS_PAGE}/${tool}` : `#/${TOOLS_PAGE}`;
  }
  return MAIN_PAGES.includes(page) ? `#/${page}` : `#/${MAIN_PAGES[0]}`;
}

// Turns location.hash into { page, tool, canonical }.
// `canonical` is the cleanest hash for that route, used to tidy up odd URLs.
export function parseHash(hash) {
  const path = String(hash ?? "")
    .trim()
    .replace(/^#/, "")
    .split("?")[0];
  const [first = "", second = ""] = path
    .split("/")
    .filter(Boolean)
    .map((part) => part.toLowerCase());

  let page = MAIN_PAGES[0];
  let tool = null;

  if (first === TOOLS_PAGE) {
    page = TOOLS_PAGE;
    tool = TOOL_SLUGS.includes(second) ? second : null;
  } else if (MAIN_PAGES.includes(first)) {
    page = first;
  }

  return { page, tool, canonical: buildHash(page, tool) };
}

// Decides what the app should do when the hash changes (or on first load).
//   route:   the route to render; reuses `prev` when nothing changed so React skips a render
//   rewrite: a canonical hash to replace the URL with, or null to leave the URL alone.
//            An empty hash is left alone so the plain site URL stays clean.
export function resolveRoute(hash, prev = null) {
  const next = parseHash(hash);
  const same = prev && prev.page === next.page && prev.tool === next.tool;
  const rewrite = hash && hash !== next.canonical ? next.canonical : null;
  return { route: same ? prev : next, rewrite };
}
