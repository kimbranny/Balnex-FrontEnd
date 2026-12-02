// Pool discovery tests. EVERYTHING HERE IS MOCKED: a fake chain (account map) and fake RPC methods. They check
// the verification and discovery LOGIC only. They do not prove that any RPC provider supports
// getProgramAccounts for the CPMM program, or that real Raydium accounts parse this way.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";

const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "").replace("${CLUSTER}", "devnet");
const D = await loadSrc("lib/poolDiscovery.js", tokenSrc);
const t = makeRunner();

const PROGRAM = "CPMM_PROGRAM", TOKENP = "TOKEN_PROGRAM", AUTH = "POOL_AUTHORITY", WSOL = "WSOL", CONFIG0 = "CONFIG_0", CONFIG1 = "CONFIG_1";
const WALLET = "WALLET1", MINT = "TOKEN_MINT", OTHER_MINT = "OTHER_MINT";
const enc = (name) => { const b = new Uint8Array(32); [...name].forEach((c, i) => { b[i] = c.charCodeAt(0); }); return b; };
const toBase58 = (bytes) => (typeof bytes === "string" ? bytes : String.fromCharCode(...[...bytes].filter((b) => b !== 0)));
const derivePoolId = (c, a, b) => `pool(${c},${a},${b})`;
const sortMints = (a, b) => (a <= b ? [a, b] : [b, a]);

const poolData = ({ config = CONFIG0, creator = WALLET, v0, v1, lp, m0, m1, status = 0, disc = D.POOL_DISCRIMINATOR }) => {
  const d = new Uint8Array(637);
  disc.forEach((b, i) => { d[i] = b; });
  const put = (o, name) => d.set(enc(name), o);
  put(8, config); put(40, creator); put(72, v0); put(104, v1); put(136, lp); put(168, m0); put(200, m1); d[329] = status;
  return d;
};
const mintData = (authority, supply = 1000n) => {
  const d = new Uint8Array(82);
  if (authority) { d[0] = 1; d.set(enc(authority), 4); }
  let s = supply; for (let i = 0; i < 8; i += 1) { d[36 + i] = Number(s & 0xffn); s >>= 8n; }
  d[44] = 9;
  return d;
};
const tokenAcctData = (mint, owner, amount) => {
  const d = new Uint8Array(165); d.set(enc(mint), 0); d.set(enc(owner), 32);
  let s = BigInt(amount); for (let i = 0; i < 8; i += 1) { d[64 + i] = Number(s & 0xffn); s >>= 8n; }
  return d;
};

// A healthy chain with one Token/SOL pool at config 0 created by WALLET.
const [M0, M1] = sortMints(MINT, WSOL);
const POOL = derivePoolId(CONFIG0, M0, M1);
function chain(over = {}) {
  const a = new Map();
  a.set(CONFIG0, { owner: PROGRAM, data: new Uint8Array(40) });
  a.set(POOL, { owner: PROGRAM, data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1 }) });
  a.set("LPMINT", { owner: TOKENP, data: mintData(AUTH) });
  a.set("VAULT0", { owner: TOKENP, data: tokenAcctData(M0, AUTH, 500n) });
  a.set("VAULT1", { owner: TOKENP, data: tokenAcctData(M1, AUTH, 700n) });
  a.set(MINT, { owner: TOKENP, data: mintData(WALLET) });
  for (const [k, v] of Object.entries(over)) { if (v === null) a.delete(k); else a.set(k, v); }
  return a;
}
function conn(accounts, o = {}) {
  const c = { calls: [], gpaFilters: [] };
  c.getMultipleAccountsInfo = async (keys) => { c.calls.push("multi"); if (o.rpcDown) throw new Error("rpc down"); return keys.map((k) => accounts.get(k) || null); };
  c.getProgramAccounts = async (_p, cfg) => {
    c.calls.push("gpa"); c.gpaFilters.push(cfg.filters[0].memcmp);
    const { offset, bytes } = cfg.filters[0].memcmp;
    if (o.gpaFails === true || (o.gpaFails === "creator" && offset === 40) || (o.gpaFails === "lp" && offset === 136)) throw new Error("getProgramAccounts is not available");
    const out = [];
    for (const [k, v] of accounts) if (v.owner === PROGRAM && v.data.length === 637 && toBase58(v.data.slice(offset, offset + 32)) === bytes) out.push({ pubkey: k });
    return out;
  };
  c.getParsedTokenAccountsByOwner = async (_o, filter) => {
    c.calls.push("parsed");
    if (o.tokensFail) throw new Error("token accounts timed out");
    const held = o.held || [{ mint: "LPMINT", amount: "300" }, { mint: MINT, amount: "1000" }];
    return { value: held.filter((h) => !filter.mint || h.mint === filter.mint).map((h) => ({ account: { data: { parsed: { info: { mint: h.mint, tokenAmount: { amount: h.amount } } } } } })) };
  };
  return c;
}
const ctx = (o = {}) => ({
  cluster: "devnet", programId: PROGRAM, tokenProgram: TOKENP, wsol: WSOL, authority: AUTH,
  toKey: (v) => v, toBase58, derivePoolId, sortMints,
  deriveConfigId: (i) => (i === 0 ? CONFIG0 : i === 1 ? CONFIG1 : `CONFIG_${i}`),
  assertNetwork: async () => { if (o.mismatch) throw new Error("This RPC is on Solana Mainnet, not Devnet."); },
});

// ---------- verification ----------
{ const c = conn(chain()); const r = await D.verifyCandidate(c, POOL, ctx());
  t.ok("valid pool: verified with the right pair, LP mint and vault balances", r.status === "verified" && r.pool.tokenMint === MINT && r.pool.lpMint === "LPMINT" && r.pool.pairsWithSol && r.pool.vaultTokenRaw === (M0 === MINT ? 500n : 700n) && r.pool.vaultSolRaw === (M0 === WSOL ? 500n : 700n) && r.pool.poolCreator === WALLET); }
{ const r = await D.verifyCandidate(conn(chain({ [POOL]: { owner: "SOMEONE_ELSE", data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1 }) } })), POOL, ctx());
  t.ok("invalid program id: rejected", r.status === "invalid" && /isn't owned by the Raydium CPMM program/.test(r.reason)); }
{ const r = await D.verifyCandidate(conn(chain()), "NOPE", ctx());
  t.ok("missing account: not_found, not invalid", r.status === "not_found"); }
{ const r = await D.verifyCandidate(conn(chain({ [POOL]: { owner: PROGRAM, data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1, disc: [1, 2, 3, 4, 5, 6, 7, 8] }) } })), POOL, ctx());
  t.ok("program-owned account that isn't a PoolState: rejected", r.status === "invalid" && /isn't a pool/.test(r.reason)); }
{ const r = await D.verifyCandidate(conn(chain({ [POOL]: { owner: PROGRAM, data: new Uint8Array(100) } })), POOL, ctx());
  t.ok("too-short pool data: rejected", r.status === "invalid"); }
{ const r = await D.verifyCandidate(conn(chain({ VAULT0: { owner: TOKENP, data: tokenAcctData("WRONG_MINT", AUTH, 500n) } })), POOL, ctx());
  t.ok("wrong token mint in a vault: rejected", r.status === "invalid" && /vaults/.test(r.reason)); }
{ const r = await D.verifyCandidate(conn(chain({ VAULT1: { owner: TOKENP, data: tokenAcctData(M1, "ATTACKER", 700n) } })), POOL, ctx());
  t.ok("vault not controlled by the pool authority: rejected", r.status === "invalid"); }
{ const fake = derivePoolId(CONFIG0, M0, "FAKE_MINT");
  const r = await D.verifyCandidate(conn(chain({ [fake]: { owner: PROGRAM, data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1 }) } })), fake, ctx());
  t.ok("pool address that isn't the canonical PDA for its mints: rejected", r.status === "invalid" && /canonical/.test(r.reason)); }
{ const r = await D.verifyCandidate(conn(chain({ LPMINT: { owner: TOKENP, data: mintData("ATTACKER") } })), POOL, ctx());
  t.ok("wrong LP mint authority: rejected", r.status === "invalid" && /LP mint/.test(r.reason)); }
{ const r = await D.verifyCandidate(conn(chain({ LPMINT: { owner: "SYSTEM", data: mintData(AUTH) } })), POOL, ctx());
  t.ok("LP mint not owned by the token program: rejected", r.status === "invalid"); }
{ const r = await D.verifyCandidate(conn(chain({ LPMINT: null })), POOL, ctx());
  t.ok("missing LP mint: rejected", r.status === "invalid"); }
{ const r = await D.verifyCandidate(conn(chain({ [CONFIG0]: null })), POOL, ctx());
  t.ok("missing AMM config: rejected", r.status === "invalid" && /configuration/.test(r.reason)); }
{ const [a, b] = sortMints(MINT, OTHER_MINT); const id = derivePoolId(CONFIG0, a, b);
  const r = await D.verifyCandidate(conn(chain({ [id]: { owner: PROGRAM, data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: a, m1: b }) }, VAULT0: { owner: TOKENP, data: tokenAcctData(a, AUTH, 1n) }, VAULT1: { owner: TOKENP, data: tokenAcctData(b, AUTH, 1n) } })), id, ctx());
  t.ok("genuine non-SOL pair is 'unsupported', never 'verified'", r.status === "unsupported" && r.pool.pairsWithSol === false); }
{ const r = await D.verifyCandidate(conn(chain(), { rpcDown: true }), POOL, ctx());
  t.ok("RPC failure: status error (not invalid, not not_found)", r.status === "error" && /rpc down/.test(r.reason)); }

// ---------- discovery ----------
{ const c = conn(chain()); const r = await D.discoverPools(c, { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  t.ok("duplicate discovery (creator search AND held LP token find the same pool): listed once", r.ok && r.pools.length === 1 && r.pools[0].poolId === POOL && r.complete);
  t.ok("LP balance of the connected wallet is shown", r.pools[0].lpBalanceRaw === 300n);
  t.ok("searches are filtered on-chain by creator and LP mint offsets", c.gpaFilters.some((f) => f.offset === 40 && f.bytes === WALLET) && c.gpaFilters.some((f) => f.offset === 136 && f.bytes === "LPMINT")); }
{ storage.clear(); // "localStorage cleared": discovery has no stored records at all
  const r = await D.discoverPools(conn(chain()), { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  const pool = r.pools[0].pool; const plan = D.planRecordFor(pool, WALLET, []);
  const record = D.recordFromDiscovery(pool, WALLET, "devnet", PROGRAM, 123);
  t.ok("pool found after localStorage is cleared, and a record can be rebuilt from the chain", plan.action === "add" && record.poolId === POOL && record.mint === MINT && record.lpMint === "LPMINT" && record.discovered === true && record.cluster === "devnet");
  t.ok("a discovered record has no invented deposit or signature data", record.signature === undefined && record.tokenDeposited === undefined && record.solDeposited === undefined && record.recovery === undefined);
  t.ok("saved record for the same pool: not added twice", D.planRecordFor(pool, WALLET, [record]).action === "exists");
  t.ok("a different pool already recorded for the token: conflict, not overwritten", D.planRecordFor(pool, WALLET, [{ ...record, poolId: "OTHER_POOL" }]).action === "conflict");
  t.ok("another wallet's record doesn't block this wallet", D.planRecordFor(pool, WALLET, [{ ...record, owner: "WALLET2" }]).action === "add"); }
{ const r = await D.discoverPools(conn(chain(), { gpaFails: "creator" }), { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  t.ok("partial results: creator search fails, LP-held search still finds the pool, result marked incomplete", r.ok && r.pools.length === 1 && r.complete === false && r.issues.some((m) => /you created/.test(m))); }
{ const r = await D.discoverPools(conn(chain(), { gpaFails: true }), { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  t.ok("getProgramAccounts unavailable: no pools, reported as INCOMPLETE (never 'you have no pools')", r.ok && r.pools.length === 0 && r.complete === false && r.issues.length >= 1); }
{ const r = await D.discoverPools(conn(chain(), { gpaFails: true, tokensFail: true }), { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  t.ok("RPC timeout reading wallet tokens: incomplete with an honest message", r.complete === false && r.issues.some((m) => /token accounts/.test(m))); }
{ const r = await D.discoverPools(conn(chain(), { rpcDown: true }), { kind: "mint", value: MINT, owner: WALLET }, ctx());
  t.ok("RPC down during a mint search: not ok, no pools claimed", r.ok === false && r.pools.length === 0 && /rpc down/.test(r.message)); }
{ const c = conn(chain()); const r = await D.discoverPools(c, { kind: "wallet", value: WALLET, owner: WALLET }, ctx({ mismatch: true }));
  t.ok("network mismatch: blocked before any chain read", r.ok === false && r.blocked === true && c.calls.length === 0 && /Mainnet/.test(r.message)); }
{ const c = conn(chain()); const r = await D.discoverPools(c, { kind: "mint", value: MINT, owner: WALLET }, ctx());
  t.ok("search by mint: derives the pool under live configs only and verifies it", r.ok && r.pools.length === 1 && r.pools[0].status === "verified" && r.pools[0].poolId === POOL); }
{ const pool1 = derivePoolId(CONFIG1, M0, M1);
  const accts = chain({ [CONFIG1]: { owner: PROGRAM, data: new Uint8Array(40) }, [pool1]: { owner: PROGRAM, data: poolData({ config: CONFIG1, v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1 }) } });
  const r = await D.discoverPools(conn(accts), { kind: "mint", value: MINT, owner: WALLET }, ctx());
  t.ok("two pools for one token (two fee configs) are both found, each once", r.pools.length === 2 && new Set(r.pools.map((p) => p.poolId)).size === 2); }
{ const r = await D.discoverPools(conn(chain()), { kind: "mint", value: "UNKNOWN_MINT", owner: WALLET }, ctx());
  t.ok("a token with no pool: complete, empty result", r.ok && r.pools.length === 0 && r.complete); }
{ const r1 = await D.discoverPools(conn(chain()), { kind: "auto", value: POOL, owner: WALLET }, ctx());
  const r2 = await D.discoverPools(conn(chain()), { kind: "auto", value: MINT, owner: WALLET }, ctx());
  const r3 = await D.discoverPools(conn(chain({ RANDOM: { owner: "SYSTEM", data: new Uint8Array(0) } })), { kind: "auto", value: "RANDOM", owner: WALLET }, ctx());
  const r4 = await D.discoverPools(conn(chain()), { kind: "auto", value: "NOPE", owner: WALLET }, ctx());
  t.ok("auto: a pool address is verified directly", r1.ok && r1.pools[0].status === "verified");
  t.ok("auto: a token mint address triggers a mint search", r2.ok && r2.pools.length === 1);
  t.ok("auto: something else is refused with a clear message", r3.ok === false && /neither a Raydium CPMM pool nor/.test(r3.message));
  t.ok("auto: a missing account is reported, not treated as an empty search", r4.ok === false && /No account exists/.test(r4.message)); }
{ const r = await D.discoverPools(conn(chain({ [POOL]: { owner: "SOMEONE_ELSE", data: poolData({ v0: "VAULT0", v1: "VAULT1", lp: "LPMINT", m0: M0, m1: M1 }) } })), { kind: "address", value: POOL, owner: WALLET }, ctx());
  t.ok("a fake pool at the right address is listed as invalid and never as verified", r.pools[0].status === "invalid" && !r.pools.some((p) => p.status === "verified")); }
{ const many = []; const a = chain();
  for (let i = 0; i < 25; i += 1) { a.set(`LP${i}`, { owner: TOKENP, data: mintData(AUTH) }); many.push({ mint: `LP${i}`, amount: "1" }); }
  const r = await D.discoverPools(conn(a, { held: many }), { kind: "wallet", value: WALLET, owner: WALLET }, ctx());
  t.ok("more LP tokens than the cap: only the cap is searched and the result is marked incomplete", r.complete === false && r.issues.some((m) => /only the first 20/.test(m))); }
t.ok("parse helpers reject short data", D.parsePoolAccount(new Uint8Array(10), toBase58) === null && D.parseSplMint(new Uint8Array(10), toBase58) === null && D.parseSplTokenAccount(new Uint8Array(10), toBase58) === null);
t.ok("PoolState discriminator is the 8-byte sha256 of account:PoolState", (await import("node:crypto")).createHash("sha256").update("account:PoolState").digest().subarray(0, 8).every((b, i) => b === D.POOL_DISCRIMINATOR[i]));
process.exit(t.done("poolDiscovery (mocked chain)") ? 1 : 0);
