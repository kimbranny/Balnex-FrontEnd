/* global __BALNEX_BUILD__ */
// Which Git commit this deployment was built from, shown in the footer so a preview can be checked on any device.
// Only a commit hash and a branch name are ever injected (see vite.config.js); no environment variable or secret is
// read here. Values are validated again before display, so a malformed value shows as "unknown" instead of raw text.

const SHA = /^[0-9a-f]{7,40}$/i;
const REF = /^[A-Za-z0-9._\/-]{1,80}$/;

export function formatBuild(raw) {
  const sha = typeof raw?.sha === "string" && SHA.test(raw.sha) ? raw.sha.toLowerCase() : "";
  const ref = typeof raw?.ref === "string" && REF.test(raw.ref) ? raw.ref : "";
  return { short: sha ? sha.slice(0, 7) : "unknown", sha, ref };
}

export function getBuild() {
  return formatBuild(typeof __BALNEX_BUILD__ !== "undefined" ? __BALNEX_BUILD__ : null);
}
