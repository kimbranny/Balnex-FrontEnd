// MOCKED (fake chain reads and a fake address derivation; nothing touches a network). The server-side pool check used by the
// global lifecycle lock: every claim is decoded from the pool account and cross-checked; anything odd or unreadable fails closed.
import { makeRunner } from "./load.mjs";
import { LOCKED_LP, WSOL, encodeBase58, evaluatePool, evidenceOf } from "../src/lib/poolEvidence.js";
const t = makeRunner();
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const fromB58 = (text) => { let n = 0n; for (const c of text) n = n * 58n + BigInt(ALPHA.indexOf(c)); const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; } for (const c of text) { if (c !== "1") break; out.unshift(0); } return Uint8Array.from(out); };
const addr = (n) => encodeBase58(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 7)));
t.ok("base58 helper round-trips", encodeBase58(fromB58(addr(9))) === addr(9) && fromB58(WSOL).length === 32 && encodeBase58(fromB58(WSOL)) === WSOL);

const PROGRAM = addr(1), POOL = addr(2), MINT = addr(3), CONFIG = addr(4), CREATOR = addr(5);
const map = new Map(); let next = 100;
const derive = (seeds) => { const k = JSON.stringify(seeds); if (!map.has(k)) map.set(k, addr(next++)); return map.get(k); };
const AUTH = derive(["vault_and_lp_mint_auth_seed"]);
const pool = { pk: POOL };
const LPM = derive(["pool_lp_mint", pool]), OBS = derive(["observation", pool]);
const VA = derive(["pool_vault", pool, { pk: WSOL }]), VB = derive(["pool_vault", pool, { pk: MINT }]);

function poolData(o = {}) {
  const d = new Uint8Array(637);
  const put = (i, a) => d.set(fromB58(a), 8 + 32 * i);
  put(0, o.config || CONFIG); put(1, o.creator || CREATOR); put(2, o.vaultA || VA); put(3, o.vaultB || VB); put(4, o.lpMint || LPM);
  put(5, o.mintA || WSOL); put(6, o.mintB || MINT); put(9, o.observation || OBS);
  d[330] = 9;
  let v = o.lpSupply ?? 1100n; for (let i = 0; i < 8; i += 1) { d[333 + i] = Number(v & 255n); v >>= 8n; }
  return d;
}
const reads = (o = {}) => ({
  account: async (a) => { if (o.throws) throw new Error("rpc down"); if (a === POOL) return o.noPool ? null : { owner: o.owner || PROGRAM, data: o.short ? new Uint8Array(10) : poolData(o.state) }; if (a === (o.state?.config || CONFIG)) return o.noConfig ? null : { owner: o.configOwner || PROGRAM, data: new Uint8Array(8) }; return null; },
  tokenAccount: async (a) => {
    if (a === VA) return o.vaultA === null ? null : { mint: o.vaMint || WSOL, owner: o.vaOwner || AUTH, amount: 500n };
    if (a === VB) return { mint: MINT, owner: AUTH, amount: 900n };
    return null;
  },
  mintSupply: async () => (o.supply === undefined ? 1000n : o.supply),
});
const run = (o) => evaluatePool({ poolId: POOL, programId: PROGRAM, reads: reads(o), derive });
const bad = async (o, reason, label) => { const r = await run(o); t.ok(label, r.ok === false && r.reason === reason, JSON.stringify(r)); };

{ const r = await run({});
  t.ok("valid pool: ok, token mint DERIVED from the pool (not supplied)", r.ok && r.mint === MINT && r.lpMint === LPM && r.creator === CREATOR);
  t.ok("valid pool: reserves, supplies and lock read from the chain", r.solReserve === 500n && r.tokenReserve === 900n && r.mintSupply === 1000n && r.stateLpSupply === 1100n && r.lockedLp === LOCKED_LP);
  t.ok("valid pool with LP outstanding: has liquidity, not drained", r.hasLiquidity === true && r.drained === false);
  const e = evidenceOf(r); t.ok("evidence is JSON-safe strings", e.solReserve === "500" && e.lpMintSupply === "1000" && JSON.stringify(e).length > 20); }
{ const r = await run({ supply: 0n, state: { lpSupply: 100n } });
  t.ok("every holder withdrew: LP mint supply 0 (state still counts the 100 locked) -> drained, vault remainder ignored", r.ok && r.drained === true && r.hasLiquidity === false && r.solReserve === 500n && r.tokenReserve === 900n); }
{ const r = await run({ supply: 0n, state: { lpSupply: 100n } }); t.ok("non-zero vault dust is NOT treated as liquidity (no invented threshold)", r.drained === true); }

await bad({ noPool: true }, "not_found", "no account at the pool address -> not_found");
await bad({ owner: addr(77) }, "not_cpmm", "an account owned by another program is rejected");
await bad({ short: true }, "bad_layout", "an account too short to be a pool is rejected");
await bad({ state: { mintA: MINT, mintB: addr(8) } }, "not_sol_pair", "a pool without wSOL is rejected");
await bad({ state: { mintA: WSOL, mintB: WSOL } }, "not_sol_pair", "a pool with the same mint twice is rejected");
await bad({ state: { lpMint: addr(55) } }, "address_mismatch", "an LP mint that isn't the derived one is rejected (the trust gap)");
await bad({ state: { vaultA: addr(56) } }, "address_mismatch", "a vault that isn't the derived one is rejected");
await bad({ state: { observation: addr(57) } }, "address_mismatch", "an observation account that isn't derived is rejected");
await bad({ configOwner: addr(58) }, "config_unrecognised", "an AMM config owned by another program is rejected");
await bad({ noConfig: true }, "config_unrecognised", "a missing AMM config is rejected");
await bad({ vaultA: null }, "vault_mismatch", "a vault that isn't a token account is rejected");
await bad({ vaMint: MINT }, "vault_mismatch", "a vault holding the wrong token is rejected");
await bad({ vaOwner: addr(59) }, "vault_mismatch", "a vault not owned by the pool authority is rejected");
await bad({ supply: null }, "lp_mint_unreadable", "an unreadable LP mint is rejected");
await bad({ supply: 1099n }, "lp_supply_inconsistent", "pool lp_supply vs LP mint supply not differing by the documented 100 -> inconsistent, never advances");
await bad({ supply: 1100n }, "lp_supply_inconsistent", "no lock difference at all is also inconsistent");
await bad({ throws: true }, "unreadable", "any failed read -> unreadable (never a pass)");
{ const r = await evaluatePool({ poolId: POOL, programId: PROGRAM, reads: reads() }); t.ok("no address derivation provided -> fails closed", r.ok === false && r.reason === "unreadable"); }
process.exit(t.done("poolEvidence (MOCKED)") ? 1 : 0);
