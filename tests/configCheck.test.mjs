// Network-configuration validation. Pure logic, no network. (Tests of the config's effect inside the real banner are in ui.test.mjs.)
import { loadSrc, makeRunner } from "./load.mjs";
const C = await loadSrc("lib/configCheck.js");
const t = makeRunner();
const c = (cluster, rpc) => C.checkConfig({ cluster, rpc });

t.ok("nothing set: Devnet, no warnings", (() => { const r = c(undefined, undefined); return r.cluster === "devnet" && r.rpc === "" && r.warnings.length === 0; })());
t.ok("empty strings behave like unset", (() => { const r = c("", ""); return r.cluster === "devnet" && r.warnings.length === 0; })());
t.ok("explicit devnet: Devnet, no warnings", c("devnet", "").cluster === "devnet" && c("devnet", "").warnings.length === 0);
t.ok("exact 'mainnet' selects Mainnet", c("mainnet", "https://rpc.example.com/key").cluster === "mainnet");
for (const bad of ["Mainnet", "MAINNET", "mainnet-beta", "mainet", "main", "prod", "1", "true"]) {
  const r = c(bad, "");
  t.ok(`"${bad}" never selects Mainnet: Devnet plus a visible warning`, r.cluster === "devnet" && r.warnings.some((w) => /VITE_SOLANA_CLUSTER/.test(w) && /Devnet/.test(w)));
}
t.ok("surrounding whitespace is tolerated for the exact value", c(" mainnet ", "").cluster === "mainnet");
t.ok("an over-long invalid value is truncated in the warning", c("x".repeat(500), "").warnings[0].length < 200);
t.ok("valid https RPC is kept", c("devnet", "https://api.devnet.solana.com").rpc === "https://api.devnet.solana.com");
t.ok("http RPC on localhost is allowed (local validator)", c("devnet", "http://localhost:8899").rpc === "http://localhost:8899");
for (const bad of ["not a url", "http://rpc.example.com", "ftp://x.example.com", "javascript:alert(1)", "//rpc.example.com", "wss://rpc.example.com"]) {
  const r = c("devnet", bad);
  t.ok(`unusable RPC "${bad}" is ignored with a warning`, r.rpc === "" && r.warnings.some((w) => /VITE_SOLANA_RPC/.test(w)));
}
t.ok("Mainnet without a private RPC warns about the public endpoint", c("mainnet", "").warnings.some((w) => /public Mainnet endpoint/.test(w)));
t.ok("Mainnet with a private RPC has no such warning", c("mainnet", "https://rpc.example.com/key").warnings.length === 0);
t.ok("Devnet without a private RPC has no warning (public Devnet is fine)", c("devnet", "").warnings.length === 0);
t.ok("non-string inputs are treated as unset", c(123, {}).cluster === "devnet");
t.ok("the RPC value itself is never echoed in a warning", !c("devnet", "https://user:secretkey@rpc.example.com").warnings.some((w) => /secretkey/.test(w)) && !c("devnet", "not a url secretkey").warnings.some((w) => /secretkey/.test(w)));
t.done("configCheck");
