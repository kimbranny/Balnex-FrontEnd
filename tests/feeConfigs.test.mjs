import { loadSrc } from "./load.mjs";
const m = await loadSrc("lib/feeConfigs.js");
let pass = 0, fail = 0;
const check = (n, ok) => (ok ? pass++ : (fail++, console.log("FAIL", n)));
const sleep = async () => {};
const timeout = () => Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });
const mk = (impl) => { const r = { calls: 0, api: { getCpmmConfigs: async () => { r.calls++; return impl(r.calls); } } }; return r; };

m._clearFeeConfigCache();
let r = mk((n) => { if (n === 1) throw timeout(); return [{ index: 0 }]; });
check("one timeout then success returns configs", (await m.loadFeeConfigs(r, "devnet", { sleep })).length === 1 && r.calls === 2);
check("success is cached (no extra call)", (await m.loadFeeConfigs(r, "devnet", { sleep })).length === 1 && r.calls === 2);
const a = await m.loadFeeConfigs(r, "devnet", { sleep }); a[0].id = "mutated";
check("cached copy can't be mutated by callers", !("id" in (await m.loadFeeConfigs(r, "devnet", { sleep }))[0]));
m._clearFeeConfigCache();
r = mk(() => { throw timeout(); });
let err; try { await m.loadFeeConfigs(r, "devnet", { sleep }); } catch (e) { err = e; }
check("two timeouts -> throws after exactly 2 attempts", err && r.calls === 2);
check("timeout message is distinct and says nothing was submitted", /didn't respond in time/.test(m.describeFeeConfigError(err)) && /Nothing was submitted/.test(m.describeFeeConfigError(err)));
check("other errors keep their message", /boom/.test(m.describeFeeConfigError(new Error("boom"))));
m._clearFeeConfigCache();
r = mk(() => []);
await m.loadFeeConfigs(r, "devnet", { sleep }); await m.loadFeeConfigs(r, "devnet", { sleep });
check("empty result is not cached", r.calls === 2);
console.log(`fee-config loader (mocked API; not a live Raydium test): ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
