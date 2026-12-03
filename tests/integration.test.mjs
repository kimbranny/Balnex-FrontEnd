// Integration-boundary tests. EVERYTHING HERE IS MOCKED: fake RPC connections and hand-built account data.
// They check that BALNEX modules agree with each other (shared data shapes, guards, recovery rules). They do NOT
// prove anything about live Solana RPC, Phantom, Raydium, or real Token-2022 mints.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const stage = `class StageError extends Error { constructor(s, m, d = {}) { super(m); this.stage = s; this.details = d; } }`;
const N = await loadSrc("lib/network.js", stage);
const TC = await loadSrc("lib/tokenCreation.js", "");
const WS = await loadSrc("lib/walletScan.js", "");
const RAY = await loadSrc("lib/raydium.js", `${stage}
class PublicKey { constructor(v) { this.v = v; } equals(o) { return o?.v === this.v; } toBase58() { return this.v; } }
const BN = class {}; const computePair = () => {}; const withCap = () => {}; const addSlippageBps = () => {};
const checkPlanAgainstTransaction = () => []; const checkWithdrawAgainstTransaction = () => [];`);
const AL = await loadSrc("lib/addLiquidity.js", fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "").replace("${CLUSTER}", "devnet"));
const t = makeRunner();

const CLASSIC = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSuEb", WALLET = "WALLET1";
const PROGRAMS = [
  { id: CLASSIC, standard: "spl", label: "SPL Token", parsedProgram: "spl-token" },
  { id: T22, standard: "token-2022", label: "Token-2022", parsedProgram: "spl-token-2022" },
];

// ---- 1. Connect -> scan -> Manage gating (the filters below are the ones Manage/Liquidity apply) ----
{
  const acct = (mint, owner, program, amount, decimals) => ({ account: { owner, data: { program, parsed: { type: "account", info: { mint, owner: WALLET, state: "initialized", tokenAmount: { amount, decimals } } } } } });
  const mintAcc = (owner, program, decimals) => ({ owner, data: { program, parsed: { type: "mint", info: { decimals, supply: "1000", isInitialized: true, mintAuthority: WALLET, freezeAuthority: null } } } });
  const mints = { C1: mintAcc(CLASSIC, "spl-token", 6), T1: mintAcc(T22, "spl-token-2022", 6) };
  let failMints = false;
  const conn = {
    getParsedTokenAccountsByOwner: async (_o, { programId }) => ({ value: programId === CLASSIC ? [acct("C1", CLASSIC, "spl-token", "5", 6)] : [acct("T1", T22, "spl-token-2022", "5", 6)] }),
    getMultipleParsedAccounts: async (keys) => { if (failMints) throw new Error("rpc 503"); return { value: keys.map((k) => mints[k]) }; },
  };
  const scan = () => WS.scanWalletTokens(conn, WALLET, { programs: PROGRAMS, timeoutMs: 200 });
  const manageable = (r) => r.tokens.filter((x) => x.raw > 0n && !x.manageNote).map((x) => x.mint);
  let r = await scan();
  t.ok("scan -> only the classic token reaches pool/authority flows", manageable(r).join() === "C1" && r.tokens.length === 2);
  failMints = true;
  r = await scan();
  t.ok("partial RPC failure: tokens listed but NONE manageable (unknown authority is not 'revoked')", r.tokens.length === 2 && manageable(r).length === 0 && !r.complete);
  failMints = false;
  r = await scan();
  t.ok("retry after the failure restores the manageable token", manageable(r).join() === "C1" && r.complete);
}

// ---- 2. Create token -> verify mint -> appears in the scan consistently ----
{
  const WALLET_KEY = "11111111111111111111111111111112";
  const raw = new Uint8Array(82); const dv = new DataView(raw.buffer);
  dv.setUint32(0, 1, true); raw.set(new Uint8Array(32).fill(1), 4); dv.setBigUint64(36, 1000000n, true); raw[44] = 6; raw[45] = 1;
  const expectedAuth = TC.base58Encode(new Uint8Array(32).fill(1));
  const owner = { toBase58: () => CLASSIC };
  const v = await TC.verifyMintOnChain({ getAccountInfo: async () => ({ owner, data: raw }) }, { mint: "M", programId: CLASSIC, decimals: 6, supplyRaw: 1000000n, mintAuthority: expectedAuth, freezeAuthority: null });
  t.ok("created mint verifies against the expected values", v.state === "ok");
  const conn = {
    getParsedTokenAccountsByOwner: async (_o, { programId }) => ({ value: programId === CLASSIC ? [{ account: { owner: CLASSIC, data: { program: "spl-token", parsed: { type: "account", info: { mint: "M", owner: WALLET_KEY, state: "initialized", tokenAmount: { amount: "1000000", decimals: 6 } } } } } }] : [] }),
    getMultipleParsedAccounts: async () => ({ value: [{ owner: CLASSIC, data: { program: "spl-token", parsed: { type: "mint", info: { decimals: 6, supply: "1000000", isInitialized: true, mintAuthority: expectedAuth, freezeAuthority: null } } } }] }),
  };
  const r = await WS.scanWalletTokens(conn, WALLET_KEY, { programs: PROGRAMS });
  const tok = r.tokens[0];
  t.ok("same mint is manageable in the scan with matching decimals/authority", tok.manageNote === "" && tok.decimals === 6 && tok.mintAuthority === expectedAuth && tok.supply === "1000000");
  const wrong = await TC.verifyMintOnChain({ getAccountInfo: async () => ({ owner: { toBase58: () => T22 }, data: raw }) }, { mint: "M", programId: CLASSIC, decimals: 6, supplyRaw: 1000000n, mintAuthority: expectedAuth, freezeAuthority: null });
  t.ok("creation verification rejects a mint owned by the wrong token program", wrong.state === "mismatch");
}

// ---- 3. Token-2022 second line of defence in the transaction builders ----
{
  t.ok("classic program recognised; Token-2022, unknown and missing are not", RAY.isClassicTokenProgram(CLASSIC) && !RAY.isClassicTokenProgram(T22) && !RAY.isClassicTokenProgram(undefined));
  let err; try { await RAY.prepareCreatePool({}, { mintInfo: { programId: T22 }, tokenRaw: 1n, solRaw: 1n }); } catch (e) { err = e; }
  t.ok("prepareCreatePool refuses Token-2022 before building anything", err?.stage === "prepare" && err.details.submitted === false && /Token-2022/.test(err.message));
  err = undefined; try { await RAY.prepareCreatePool({}, { mintInfo: {}, tokenRaw: 1n, solRaw: 1n }); } catch (e) { err = e; }
  t.ok("prepareCreatePool refuses a mint with no program info", err?.stage === "prepare");
  const sdk = { DEVNET_PROGRAM_ID: { CREATE_CPMM_POOL_PROGRAM: { v: "CPMM", equals: (o) => o?.v === "CPMM", toBase58: () => "CPMM" } }, CREATE_CPMM_POOL_PROGRAM: { toBase58: () => "MAIN" } };
  const mk = (programId) => ({ cpmm: { getPoolInfoFromRpc: async () => ({ poolInfo: { mintA: { programId: CLASSIC }, mintB: { programId } }, rpcData: { baseReserve: 1, quoteReserve: 1, lpAmount: 1 } }) } });
  const conn = { getAccountInfo: async () => ({ owner: { v: "CPMM", equals: (o) => o?.v === "CPMM" } }) };
  const ok = await RAY.loadPoolState(mk(CLASSIC), conn, "POOL", sdk).catch((e) => e);
  t.ok("loadPoolState accepts a classic/classic pool", ok && !(ok instanceof Error));
  const bad = await RAY.loadPoolState(mk(T22), conn, "POOL", sdk).catch((e) => e);
  t.ok("loadPoolState (used by Add AND Remove) refuses a pool containing a Token-2022 mint", bad instanceof Error && /Token-2022/.test(bad.message));
}

// ---- 4. Network change during an operation: guard blocks, RPC trouble does not look like a mismatch ----
{
  const wrongCluster = { getGenesisHash: async () => N.GENESIS_HASHES.mainnet };
  let err; try { await N.assertExpectedNetwork(wrongCluster, { expected: "devnet" }); } catch (e) { err = e; }
  t.ok("a different cluster blocks with 'nothing was sent'", err?.details?.networkMismatch === true && err.details.submitted === false && /Nothing was sent/.test(err.message));
  const down = { getGenesisHash: async () => { throw new Error("offline"); } };
  const unk = await N.assertExpectedNetwork(down, { expected: "devnet" });
  t.ok("an unreachable RPC is 'unknown', not a mismatch", unk.status === "unknown");
  const fine = await N.assertExpectedNetwork({ getGenesisHash: async () => N.GENESIS_HASHES.devnet }, { expected: "devnet" });
  t.ok("matching cluster passes", fine.status === "ok");
}

// ---- 5. Add -> LP increase verified; unresolved attempts block duplicates ----
{
  t.ok("add: LP must increase to count as verified", AL.evaluateAdd(100n, 150n).state === "ok" && AL.evaluateAdd(100n, 100n).state === "not_visible" && AL.evaluateAdd(100n, 90n).state === "not_visible");
}
t.done("integration (all mocked; not live-chain evidence)");
