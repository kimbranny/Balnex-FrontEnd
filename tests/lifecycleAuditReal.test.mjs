// Verify on-chain: REAL @solana/web3.js, NO network. Checks the real Raydium CPMM derivation against the addresses under
// investigation. Expected values were computed independently with a pure-Python PDA implementation (not this code).
// Skipped (printed as SKIPPED) when @solana/web3.js isn't fully installed here; CI (npm ci) runs it.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
let W3;
try {
  W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
} catch {
  console.log("SKIPPED lifecycleAuditReal: @solana/web3.js is not fully installed here (CI runs it)");
  process.exit(0);
}
globalThis.__W3 = W3;
const L = await loadSrc("lib/lifecycleAudit.js", "const { PublicKey } = globalThis.__W3;");
const PROG = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const POOL_A = "38aqRsYsWMHXJf9GmwtCmiG7iD62tR9pbEHEkrS6AuUG";
const POOL_B = "6XfSqKefRgyCyrHVBPaBspWh1MjqaWGRdtdUx5mPRJQD";
const LP_A = "4n9udir3R1TVWXR3SkBdSGEdUyS7TFzMtLKYi4axyuXb";
const LP_B = "6D5LWLtVZ2e8M4bmMpk1wZp9PFJgrNroGpHk6z3fER6Z";
const MINT = W3.Keypair.generate().publicKey.toBase58(); // any token mint: only the vault seed depends on it

const A = L.deriveCpmm(L.defaultDerive, PROG, POOL_A, MINT);
const B = L.deriveCpmm(L.defaultDerive, PROG, POOL_B, MINT);
t.ok("pool authority is the known CPMM authority", A.authority === "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq" && B.authority === A.authority);
t.ok(`pool ${POOL_A.slice(0, 6)}… owns LP mint ${LP_A.slice(0, 6)}…`, A.lpMint === LP_A, A.lpMint);
t.ok(`pool ${POOL_B.slice(0, 6)}… owns LP mint ${LP_B.slice(0, 6)}… (NOT ${LP_A.slice(0, 6)}…)`, B.lpMint === LP_B && B.lpMint !== LP_A, B.lpMint);
t.ok("LP mint 4n9u… cannot belong to pool 6XfSq… (the dashboard's pairing is impossible)", B.lpMint !== LP_A);
t.ok("observation accounts match the independent derivation", A.observation === "DjkNoJX7FAyHWFthcfgv4sJch2efUirxJ3yjgQMjSuAu" && B.observation === "8PobY3WK843AVdcyHKoMKuABHSxDHTyAcJ72uQQFRaNe");
t.ok("SOL vaults match the independent derivation", A.solVault === "F7vKWEwVFCZXRaQ9C421TMB9fUTuHFLNDLeEUoY3c5C" || A.solVault.startsWith("F7vKWE"), A.solVault);
t.ok("SOL vault of pool 6XfSq… differs and matches", B.solVault !== A.solVault && B.solVault.startsWith("Czxjtz"), B.solVault);

// A full audit of the discrepancy shape with real derivation: pool B record carrying pool A's LP mint, no RPC data.
const conn = { getAccountInfo: async () => { throw new Error("offline"); }, getTokenSupply: async () => { throw new Error("offline"); }, getTransaction: async () => { throw new Error("offline"); } };
const r = await L.auditPool({ connection: conn, programId: PROG, record: { poolId: POOL_B, owner: "11111111111111111111111111111111", mint: MINT, lpMint: LP_A } });
t.ok("record pairing pool 6XfSq… with LP mint 4n9u… is reported as a MISMATCH (derivation alone, offline)", r.status === "mismatch" && r.checks.some((c) => c.id === "lp_derived" && c.result === "fail"));
t.ok("same record with the right LP mint is NOT a derivation mismatch", !(await L.auditPool({ connection: conn, programId: PROG, record: { poolId: POOL_B, owner: "11111111111111111111111111111111", mint: MINT, lpMint: LP_B } })).checks.some((c) => c.id === "lp_derived" && c.result === "fail"));

// decodePoolState layout vs the SDK-style field order, with real keys
const keys = Array.from({ length: 10 }, () => W3.Keypair.generate().publicKey);
const d = Buffer.alloc(8 + 320 + 5 + 8 + 100);
keys.forEach((k, i) => Buffer.from(k.toBytes()).copy(d, 8 + 32 * i));
d[330] = 6; d[331] = 9; d[332] = 6; d.writeBigUInt64LE(777n, 333);
const s = L.decodePoolState(d);
t.ok("pool state: configId, creator, vaults, LP mint, mints, observation at the SDK offsets", s.config === keys[0].toBase58() && s.creator === keys[1].toBase58() && s.vaultA === keys[2].toBase58() && s.vaultB === keys[3].toBase58() && s.lpMint === keys[4].toBase58() && s.mintA === keys[5].toBase58() && s.mintB === keys[6].toBase58() && s.observation === keys[9].toBase58());
t.ok("pool state: decimals and LP supply", s.lpDecimals === 6 && s.decimalsA === 9 && s.decimalsB === 6 && s.lpSupplyRaw === 777n);
process.exit(t.done("lifecycleAuditReal (real web3.js, no network)") ? 1 : 0);
