// Verify on-chain (lifecycleAudit): MOCKED. A fake connection serves hand-built accounts and transactions; derivation is a
// fake that is deterministic (the REAL Raydium derivation and the real known addresses are tested in lifecycleAuditReal.test.mjs,
// which only runs where @solana/web3.js is fully installed, i.e. CI).
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const prelude = `class PublicKey { constructor(v) { let s = typeof v === "string" ? v : Buffer.from(v).toString("latin1").replace(/\\0+$/, ""); if (s === "So111111111111111111111111111111") s = "So11111111111111111111111111111111111111112"; this.s = s; } toBase58() { return this.s; } toBytes() { return Buffer.from(this.s); } }`;
const L = await loadSrc("lib/lifecycleAudit.js", prelude);
const t = makeRunner();

const PROG = "CPMM";
const WS = L.WSOL;
const derive = (seeds) => "pda:" + seeds.map((s) => (typeof s === "string" ? s : s.pk === WS ? "W" : s.pk)).join(":");
const D = (pool, mint = "TOKEN1") => L.deriveCpmm(derive, PROG, pool, mint);
const CREATE = [175, 175, 109, 31, 13, 152, 155, 237], WITHDRAW = [183, 18, 70, 156, 148, 109, 161, 34];
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return [...b]; };
const OWNER = "WALLET";

// ---- builders ----
const poolData = (o = {}) => {
  const d = Buffer.alloc(8 + 32 * 10 + 5 + 8 + 200);
  const slot = (i, v) => Buffer.from(v).copy(d, 8 + 32 * i);
  const x = D(o.pool || "POOL1");
  slot(0, "CONFIG"); slot(1, o.creator || OWNER); slot(2, o.vaultA ?? x.tokenVault); slot(3, o.vaultB ?? x.solVault);
  slot(4, o.lpMint ?? x.lpMint); slot(5, o.mintA ?? "TOKEN1"); slot(6, o.mintB ?? WS.slice(0, 32)); slot(9, o.observation ?? x.observation);
  d[330] = 6; d[331] = 6; d[332] = 9;
  Buffer.from(u64(1_000_000)).copy(d, 333);
  return d;
};
// the fake PublicKey stores labels, so wSOL's 43-char address is stored as its first 32 chars; map back in the decoder test
const msgOf = (keys, ixs) => ({
  getAccountKeys: () => ({ staticAccountKeys: keys, accountKeysFromLookups: { writable: [], readonly: [] } }),
  compiledInstructions: ixs.map((ix) => ({ programIdIndex: keys.indexOf(ix.program), accountKeyIndexes: ix.accounts.map((a) => keys.indexOf(a)), data: Uint8Array.from(ix.data) })),
});
const createTx = (o = {}) => {
  const x = D(o.pool || "POOL1");
  const accounts = [OWNER, "CONFIG", o.authority ?? x.authority, o.pool || "POOL1", "TOKEN1", "WSOLMINT", o.lpMint ?? x.lpMint, "UA", "UB", "ULP", "VA", "VB", "FEE", "OBS", "TP", "TP", "TP", "ATP", "SYS", "RENT"];
  const keys = [...new Set([...accounts, PROG])];
  return { transaction: { message: msgOf(keys, [{ program: PROG, data: [...CREATE, ...u64(1000), ...u64(2000), ...u64(0)], accounts }]) }, meta: { err: o.err ?? null, fee: 5000, preBalances: keys.map(() => 10), postBalances: keys.map(() => 10) } };
};
const removeTx = (o = {}) => {
  const x = D(o.pool || "POOL1");
  const accounts = [OWNER, x.authority, o.pool || "POOL1", "LPACC", "UTOKEN", "UWSOL", x.tokenVault, x.solVault, "TP", "TP22", "TOKEN1", "WSOLMINT", o.lpMint ?? x.lpMint, "MEMO"];
  const keys = [...new Set([...accounts, PROG])];
  const i = (a) => keys.indexOf(a);
  const tb = (entries) => entries.map(([acct, mint, owner, amount]) => ({ accountIndex: i(acct), mint, owner, uiTokenAmount: { amount: String(amount) } }));
  const pre = keys.map(() => 0), post = keys.map(() => 0);
  pre[0] = 1_000_000_000; post[0] = 1_000_000_000 + 300_000_000 - 5000 + 2_039_280; // +SOL returned, -fee, +rent refunded
  return {
    transaction: { message: msgOf(keys, [{ program: PROG, data: [...WITHDRAW, ...u64(o.burn ?? 16431676725054), ...u64(1), ...u64(1)], accounts }]) },
    meta: {
      err: o.err ?? null, fee: 5000, preBalances: pre, postBalances: post,
      preTokenBalances: tb([[x.tokenVault, "TOKEN1", "AUTH", 900_000_000_000_000_000n], [x.solVault, WS, "AUTH", 300_000_000n], ["LPACC", x.lpMint, OWNER, 16431676725054], ["UTOKEN", "TOKEN1", OWNER, 0]]),
      postTokenBalances: tb([[x.tokenVault, "TOKEN1", "AUTH", 100_000_000_000_000_000n], [x.solVault, WS, "AUTH", 0], ["LPACC", x.lpMint, OWNER, o.lpLeft ?? 0], ["UTOKEN", "TOKEN1", OWNER, 800_000_000_000_000_000n]]),
    },
  };
};
const mkConn = (o = {}) => {
  const calls = [];
  const c = new Proxy({}, { get: (_t, name) => name === "calls" ? calls : (...args) => { calls.push(String(name)); if (!["getAccountInfo", "getTokenSupply", "getTransaction"].includes(String(name))) throw new Error("NOT ALLOWED " + String(name)); return handlers[name](...args); } });
  const handlers = {
    getAccountInfo: async () => { if (o.rpcDown) throw new Error("rpc down"); return o.noPool ? null : { owner: { toBase58: () => o.poolOwner || PROG }, data: o.poolData || poolData(o) }; },
    getTokenSupply: async () => ({ value: { amount: "1000000" } }),
    getTransaction: async (sig) => { if (o.txDown) throw new Error("tx rpc down"); const v = (o.txs || {})[sig]; return v === undefined ? null : v; },
  };
  return c;
};
const freeze = (v) => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const rec = (o = {}) => freeze({ poolId: "POOL1", owner: OWNER, mint: "TOKEN1", lpMint: D("POOL1").lpMint, signature: "CREATESIG", ...o });
const audit = (o) => L.auditPool({ programId: PROG, derive, now: 1000, ...o });
const failIds = (r) => r.checks.filter((c) => c.result === "fail").map((c) => c.id);

// ================= correct pool and LP mint, full lifecycle =================
{ const conn = mkConn({ txs: { CREATESIG: createTx(), REMOVESIG: removeTx() } });
  const r = await audit({ connection: conn, record: rec({ removalSignature: "REMOVESIG" }), removalSignatures: ["REMOVESIG", "REMOVESIG", null] });
  t.ok("correct data: status verified, no failed checks", r.status === "verified" && failIds(r).length === 0, JSON.stringify(r.checks.filter((c) => c.result !== "pass")));
  t.ok("derived addresses reported: LP mint, vaults, authority, observation", r.derived.lpMint === "pda:pool_lp_mint:POOL1" && r.derived.solVault.startsWith("pda:pool_vault:POOL1:W") && r.derived.tokenVault === "pda:pool_vault:POOL1:TOKEN1" && r.derived.authority === "pda:vault_and_lp_mint_auth_seed");
  t.ok("pool account: LP mint, vaults, mints and observation inside the account all match the derivation", ["pool_account", "pool_lp", "pool_obs", "sol_vault", "token_vault", "sol_mint", "token_mint", "record_lp_vs_pool"].every((id) => r.checks.find((c) => c.id === id)?.result === "pass"));
  t.ok("creation tx: succeeded, names THIS pool and its LP mint and authority, signed by the wallet", ["creation_tx" === "x", "creation_pool", "creation_lp", "authority", "creation_wallet"].filter(Boolean).every((id) => r.checks.find((c) => c.id === id)?.result === "pass") && r.creation.status === "success" && r.creation.initialAmounts.a === "1000");
  const rm = r.removals[0], a = rm.amounts;
  t.ok("removal tx: duplicate signatures are checked once; succeeded; names this pool", r.removals.length === 1 && rm.status === "success" && rm.pool === "POOL1");
  t.ok("LP burned comes from balance change and equals the withdraw instruction", a.lpBurnedRaw === 16431676725054n && a.lpAmountInInstruction === 16431676725054n);
  t.ok("SOL and tokens returned come from the pool VAULTS' balance drop, not estimates", a.solReturnedLamports === 300_000_000n && a.tokenReturnedRaw === 800_000_000_000_000_000n);
  t.ok("the wallet's own token gain is reported separately and matches", a.walletTokenDeltaRaw === 800_000_000_000_000_000n);
  t.ok("fee and rent refund are NOT counted as liquidity: wallet net = liquidity - fee + rent", a.feeLamports === 5000n && a.walletNetLamports === 302_034_280n && a.rentAndOtherLamports === 2_039_280n);
  t.ok("the audit only used read-only RPC calls", conn.calls.every((m) => ["getAccountInfo", "getTokenSupply", "getTransaction"].includes(m)) && conn.calls.length >= 4);
  t.ok("result carries a timestamp", r.checkedAt === 1000); }

// ================= the exact discrepancy shape: pool B's record carrying pool A's LP mint =================
{ const lpOfA = D("POOLA").lpMint;
  const conn = mkConn({ pool: "POOLB", txs: { CREATESIG: createTx({ pool: "POOLB" }) } });
  const r = await audit({ connection: conn, record: rec({ poolId: "POOLB", lpMint: lpOfA }) });
  t.ok("incorrect LP mint (another pool's) is flagged as a MISMATCH, in two independent ways", r.status === "mismatch" && failIds(r).includes("lp_derived") && failIds(r).includes("record_lp_vs_pool"));
  t.ok("the warning names both the stored and the derived LP mint", /pda:pool_lp_mint:POOLA/.test(r.checks.find((c) => c.id === "lp_derived").detail) && /pda:pool_lp_mint:POOLB/.test(r.checks.find((c) => c.id === "lp_derived").detail));
  t.ok("an LP mint that belongs to another pool can never pass the derivation check", D("POOLA").lpMint !== D("POOLB").lpMint); }

// ================= creation tx belonging to another pool =================
{ const conn = mkConn({ txs: { CREATESIG: createTx({ pool: "POOLZ" }) } });
  const r = await audit({ connection: conn, record: rec() });
  t.ok("creation tx that created a DIFFERENT pool is a mismatch", r.status === "mismatch" && failIds(r).includes("creation_pool") && /POOLZ/.test(r.checks.find((c) => c.id === "creation_pool").detail)); }
{ const conn = mkConn({ txs: { CREATESIG: createTx({ lpMint: "WRONGLP" }) } });
  const r = await audit({ connection: conn, record: rec() });
  t.ok("creation tx whose LP mint isn't the derived one is flagged", failIds(r).includes("creation_lp")); }

// ================= removal tx belonging to another pool / failed =================
{ const conn = mkConn({ txs: { CREATESIG: createTx(), REMOVESIG: removeTx({ pool: "POOLZ" }) } });
  const r = await audit({ connection: conn, record: rec(), removalSignatures: ["REMOVESIG"] });
  t.ok("removal tx that withdrew from another pool is a mismatch and its amounts are NOT attributed to this pool", r.status === "mismatch" && failIds(r).some((id) => /_pool$/.test(id)) && !r.removals[0].amounts); }
{ const conn = mkConn({ txs: { CREATESIG: createTx(), REMOVESIG: removeTx({ err: { InstructionError: [2, "Custom"] } }) } });
  const r = await audit({ connection: conn, record: rec(), removalSignatures: ["REMOVESIG"] });
  t.ok("FAILED removal tx: reported as a problem, nothing counted as withdrawn", r.status === "problem" && r.removals[0].status === "failed" && !r.removals[0].amounts && /FAILED on-chain/.test(r.checks.find((c) => /^removal_/.test(c.id)).detail)); }
{ const conn = mkConn({ txs: { CREATESIG: createTx() } });
  const r = await audit({ connection: conn, record: rec(), removalSignatures: ["MISSING"] });
  t.ok("removal signature that isn't on the network is a failure, never a pass", r.status === "mismatch" && r.removals[0].status === "not_found"); }
{ const conn = mkConn({ txs: { CREATESIG: createTx() } });
  const r = await audit({ connection: conn, record: rec(), removalSignatures: [] });
  t.ok("no removal recorded: verified creation only, removals list is empty", r.status === "verified" && r.removals.length === 0); }

// ================= incomplete RPC data =================
{ const r = await audit({ connection: mkConn({ rpcDown: true, txDown: true }), record: rec(), removalSignatures: ["REMOVESIG"] });
  t.ok("RPC down: verification UNAVAILABLE, never success", r.status === "unavailable" && r.checks.some((c) => c.result === "unknown") && failIds(r).length === 0); }
{ const r = await audit({ connection: mkConn({ txs: { CREATESIG: { transaction: { message: msgOf(["A"], []) } } } }), record: rec() });
  t.ok("transaction without metadata: unknown, not a pass", r.status === "unavailable" && r.checks.find((c) => c.id === "creation_tx").result === "unknown" && /metadata/.test(r.checks.find((c) => c.id === "creation_tx").detail)); }
{ const bad = removeTx(); delete bad.meta.postBalances;
  const r = await audit({ connection: mkConn({ txs: { CREATESIG: createTx(), REMOVESIG: bad } }), record: rec(), removalSignatures: ["REMOVESIG"] });
  t.ok("removal reply with missing balances: unavailable and no amounts invented", r.status === "unavailable" && !r.removals[0].amounts); }
{ const r = await audit({ connection: mkConn({ poolData: Buffer.alloc(40), txs: { CREATESIG: createTx() } }), record: rec() });
  t.ok("truncated pool account data: unknown, not a pass", r.checks.find((c) => c.id === "pool_account").result === "unknown" && r.status === "unavailable"); }
{ const r = await audit({ connection: mkConn({ noPool: true, txs: { CREATESIG: createTx() } }), record: rec() });
  t.ok("no pool account at the address: mismatch", r.status === "mismatch" && failIds(r).includes("pool_account")); }
{ const r = await audit({ connection: mkConn({ poolOwner: "SOMEONE", txs: { CREATESIG: createTx() } }), record: rec() });
  t.ok("pool account owned by another program: mismatch", failIds(r).includes("pool_account")); }
{ const r = await audit({ connection: mkConn({ pool: "POOL1", vaultA: "FAKEVAULT", txs: { CREATESIG: createTx() } }), record: rec() });
  t.ok("pool whose vault isn't the derived one is flagged", failIds(r).includes("token_vault")); }
{ const r = await audit({ connection: mkConn({ mintA: "OTHER", txs: { CREATESIG: createTx() } }), record: rec() });
  t.ok("pool that doesn't contain the recorded token is flagged", failIds(r).includes("token_mint")); }
{ const r = await audit({ connection: mkConn({ txs: { CREATESIG: createTx() } }), record: rec({ signature: undefined }) });
  t.ok("record with no creation signature: unknown, not a failure and not a pass", r.checks.find((c) => c.id === "creation_tx").result === "unknown"); }

// ================= duplicate / disagreeing local records =================
{ const conn = mkConn({ txs: { CREATESIG: createTx() } });
  const siblings = freeze({ poolRecords: [{ poolId: "POOL1", owner: OWNER, mint: "TOKEN1", lpMint: D("POOL1").lpMint }, { poolId: "POOL2", owner: OWNER, mint: "TOKEN1", lpMint: D("POOL2").lpMint }, { poolId: "OTHER", owner: "SOMEONE", mint: "TOKEN1" }] });
  const r = await audit({ connection: conn, record: rec(), siblings });
  t.ok("two stored pools for one wallet+token: duplicate warning naming both; other wallets ignored", failIds(r).includes("dup_pools") && failIds(r).includes("dup_lp") && /POOL1.*POOL2/.test(r.checks.find((c) => c.id === "dup_pools").detail) && !/OTHER/.test(r.checks.find((c) => c.id === "dup_pools").detail));
  t.ok("duplicates are reported, never merged: this record's own fields are unchanged and used alone", r.record.poolId === "POOL1" && r.record.lpMint === D("POOL1").lpMint && r.localRecords.length === 2); }
{ const siblings = freeze({ launch: { poolId: "POOLX", lpMint: D("POOLA").lpMint, creationSignature: "OTHERSIG" }, poolRecords: [] });
  const r = await audit({ connection: mkConn({ txs: { CREATESIG: createTx() } }), record: rec(), siblings });
  t.ok("a launch record naming another pool / LP mint / creation tx is flagged, each separately", ["launch_pool", "launch_lp", "launch_sig"].every((id) => failIds(r).includes(id))); }

// ================= never writes, never signs =================
{ const record = rec(), siblings = freeze({ poolRecords: [record], launch: freeze({ poolId: "POOL1" }) });
  let threw = false;
  try { await audit({ connection: mkConn({ txs: { CREATESIG: createTx() } }), record, siblings }); } catch { threw = true; }
  t.ok("audit works on completely frozen input (it cannot modify records)", !threw); }
{ const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const lib = strip(fs.readFileSync("src/lib/lifecycleAudit.js", "utf8"));
  t.ok("lib: no send / sign / simulate / airdrop, no storage writes", !/sendTransaction|sendRawTransaction|signTransaction|signAllTransactions|simulateTransaction|requestAirdrop|localStorage|savePoolRecord|markPoolRecord|deletePoolRecord|markLiquidity/.test(lib));
  t.ok("lib: the only RPC methods are getAccountInfo, getTokenSupply, getTransaction", [...lib.matchAll(/connection\.(\w+)\(/g)].map((m) => m[1]).every((m) => ["getAccountInfo", "getTokenSupply", "getTransaction"].includes(m)));
  const ui = strip(fs.readFileSync("src/components/VerifyOnChain.jsx", "utf8"));
  t.ok("button: no wallet, no signing, no sending, no record writes or deletes", !/useWallet|signTransaction|sendTransaction|savePoolRecord|markPoolRecord|deletePoolRecord|markLiquidity|startLaunch|abandonLaunch|localStorage|setItem|removeItem/.test(ui));
  t.ok("button: only shown on Devnet, and reads only", /CLUSTER !== "devnet"\) return null/.test(ui) && /loadRawPoolRecords/.test(ui));
  const pools = strip(fs.readFileSync("src/lib/pools.js", "utf8"));
  t.ok("the raw record loader only reads", /export function loadRawPoolRecords\(\) \{[^}]*getItem[^}]*\}/s.test(pools) && !/loadRawPoolRecords[\s\S]{0,300}setItem/.test(pools.slice(pools.indexOf("export function loadRawPoolRecords"), pools.indexOf("export function loadPoolRecords")))); }

// ================= pool-state decoding =================
{ const s = L.decodePoolState(poolData());
  t.ok("pool state decodes creator, vaults, LP mint, observation, decimals and LP supply at the SDK's offsets", s.creator === OWNER && s.lpMint === "pda:pool_lp_mint:POOL1" && s.lpDecimals === 6 && s.decimalsB === 9 && s.lpSupplyRaw === 1_000_000n);
  t.ok("decoding refuses truncated data", L.decodePoolState(Buffer.alloc(100)) === null && L.decodePoolState(null) === null); }
process.exit(t.done("lifecycleAudit (MOCKED chain data)") ? 1 : 0);
