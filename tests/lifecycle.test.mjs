// Pool lifecycle + wallet/network context tests. EVERYTHING HERE IS MOCKED: fake RPC connections and an in-memory
// localStorage. The real app modules run (recovery records, attempt stores, resolvers, guards) but no chain, wallet,
// Raydium SDK or network is involved, so none of this is evidence of live behaviour.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";

globalThis.window = { dispatchEvent() {} };
const runnerPrelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", runnerPrelude);
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "").replace("${CLUSTER}", "devnet");
const T = await loadSrc("lib/tokenCreation.js");
const A = await loadSrc("lib/addLiquidity.js", tokenSrc);
const M = await loadSrc("lib/removeLiquidity.js", tokenSrc);
globalThis.__A = A; globalThis.__M = M;
const G = await loadSrc("lib/liquidityGuard.js", `const ADD_ATTEMPTS_EVENT=globalThis.__A.ADD_ATTEMPTS_EVENT,getUnresolvedAdd=globalThis.__A.getUnresolvedAdd,REMOVE_ATTEMPTS_EVENT=globalThis.__M.REMOVE_ATTEMPTS_EVENT,getUnresolvedRemove=globalThis.__M.getUnresolvedRemove;`);
const recoverySrc = fs.readFileSync("src/lib/poolRecovery.js", "utf8").replace(/^export /gm, "");
const PR = await loadSrc("lib/poolRecovery.js");
const P = await loadSrc("lib/pools.js", `const PublicKey = class {}; const fetchPool = async () => {}; ${recoverySrc}`);
const D = await loadSrc("lib/poolDiscovery.js", tokenSrc);
const L = await loadSrc("lib/launch.js", "const useConnection=()=>({});const PublicKey=class{};const useEffect=()=>{},useMemo=()=>{},useState=()=>{};");
const t = makeRunner();
const reset = () => storage.clear();
const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };

const WA = "WALLET_A", WB = "WALLET_B";
const conn = (o = {}) => ({
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); return { value: [o.status === undefined ? null : o.status] }; },
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
});

// ---- A. Create pool -> recovery record -> recover after uncertain confirmation ----
reset();
const prepared = { poolId: "POOL1", lpMint: "LP1", programId: "CPMM" };
const rec = PR.buildSubmittedRecord({ prepared, owner: WA, cluster: "devnet", mint: "MINT1", symbol: "TK", name: "Tok", signature: "SIG1", blockhash: "BH1", solRaw: 1000n, tokenDeposited: "50", now: 1 });
P.savePoolRecord(rec);
{
  const saved = P.loadPoolRecords().find((r) => r.poolId === "POOL1");
  t.ok("create: recovery record saved with signature + blockhash and marked submitted", saved?.signature === "SIG1" && saved.blockhash === "BH1" && PR.isRecoveryRecord(saved));
  const pending = await P.checkSubmittedRecord(conn({ status: null, blockhashValid: true }), saved);
  t.ok("uncertain (no status, blockhash still valid): stays 'submitted' and says it may still land", pending.status === "submitted" && /may still land/.test(pending.message));
  t.ok("a pending record can't be forgotten and blocks rebuilding", !PR.canForgetRecord(saved, pending.status) && !PR.mayRebuildAfter(pending.status));
  const delayed = await P.checkSubmittedRecord(conn({ status: { confirmationStatus: "finalized" } }), saved);
  t.ok("delayed confirmation: later check sees confirmed, still not 'failed'", delayed.status === "submitted" && /confirmed/.test(delayed.message));
  const expired = await P.checkSubmittedRecord(conn({ status: null, blockhashValid: false }), saved);
  t.ok("expired blockhash + never found: definitely did not land, rebuild allowed", expired.status === "expired" && PR.mayRebuildAfter(expired.status) && PR.canForgetRecord(saved, expired.status));
  const failed = await P.checkSubmittedRecord(conn({ status: { err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" } }), saved);
  t.ok("landed with an error: failed, nothing to recover", failed.status === "failed" && PR.mayRebuildAfter(failed.status));
  const rpc = await fails(P.checkSubmittedRecord(conn({ statusThrows: true }), saved));
  t.ok("RPC error is an error, never a verdict", rpc instanceof Error);
  const noHash = await P.checkSubmittedRecord(conn({ status: null, blockhashValid: false }), { ...saved, blockhash: null });
  t.ok("record without a blockhash can never be declared expired", noHash.status === "submitted");
}

// ---- B. Discover an existing pool -> record compatible with Liquidity / Add / Remove ----
{
  const pool = { poolId: "POOL9", tokenMint: "MINT9", lpMint: "LP9", poolCreator: WA };
  const disc = D.recordFromDiscovery(pool, WA, "devnet", "CPMM", 5);
  P.savePoolRecord(disc);
  const got = P.loadPoolRecords().find((r) => r.poolId === "POOL9");
  const needed = ["poolId", "owner", "cluster", "mint", "lpMint", "programId"];
  t.ok("discovered record carries every field Add/Remove/PoolPanel read", needed.every((k) => got[k]) && got.symbol === "" && got.signature === undefined);
  t.ok("discovered record is not mistaken for a recovery record", !PR.isRecoveryRecord(got));
  // Discovering a pool we already hold a submitted record for must not erase the recovery data.
  P.savePoolRecord(D.recordFromDiscovery({ poolId: "POOL1", tokenMint: "MINT1", lpMint: "LP1", poolCreator: WA }, WA, "devnet", "CPMM", 9));
  const merged = P.loadPoolRecords().filter((r) => r.mint === "MINT1");
  t.ok("discovery of a pool with a submitted record keeps ONE record and its signature/recovery state", merged.length === 1 && merged[0].signature === "SIG1" && PR.isRecoveryRecord(merged[0]));
}

// ---- C. Add / Remove attempts: unresolved attempts block duplicates; LP change verified ----
reset();
{
  const addAttempt = A.buildAddAttempt({ wallet: WA, poolId: "POOL1", lpMint: "LP1", signature: "ADD1", blockhash: "BH", plan: { lpRaw: 7n, capInRaw: 1n, capOtherRaw: 1n }, labels: {}, lpBefore: 100n, slippage: 1 });
  A.saveAddAttempt(addAttempt);
  t.ok("unresolved add blocks a second add for the same wallet+pool", A.getUnresolvedAdd(WA, "POOL1")?.signature === "ADD1");
  t.ok("unresolved add blocks a withdrawal on the same pool (cross-flow)", /deposit into this pool may still land/.test(G.otherFlowBlock("withdrawal", WA, "POOL1")));
  t.ok("the block is per pool: another pool is free", G.otherFlowBlock("withdrawal", WA, "POOL2") === "");
  const vc = (status) => ({ getSignatureStatuses: async () => ({ value: [status] }), isBlockhashValid: async () => ({ value: true }) });
  const up = await A.resolveAddAttempt(vc({ confirmationStatus: "confirmed" }), A.getUnresolvedAdd(WA, "POOL1"), { readLpRaw: async () => 107n });
  t.ok("add verified only when LP increased", up.status === "verified" && up.received === 7n);
  const flat = await A.resolveAddAttempt(vc({ confirmationStatus: "confirmed" }), A.getUnresolvedAdd(WA, "POOL1"), { readLpRaw: async () => 100n });
  t.ok("add confirmed but LP unchanged is NOT verified", flat.status === "confirmed");

  const rm = M.buildRemoveAttempt({ wallet: WA, poolId: "POOL1", lpMint: "LP1", signature: "RM1", blockhash: "BH", plan: { burnRaw: 40n }, labels: {}, lpBefore: 107n, slippage: 1 });
  M.saveRemoveAttempt(rm);
  t.ok("unresolved removal blocks a deposit on the same pool", /withdrawal from this pool may still land/.test(G.otherFlowBlock("deposit", WA, "POOL1")));
  const down = await M.resolveRemoveAttempt(vc({ confirmationStatus: "confirmed" }), M.getUnresolvedRemove(WA, "POOL1"), { readLpRaw: async () => 67n });
  t.ok("remove verified only when LP decreased by at least the burn", down.status === "verified");
  const small = await M.resolveRemoveAttempt(vc({ confirmationStatus: "confirmed" }), M.getUnresolvedRemove(WA, "POOL1"), { readLpRaw: async () => 100n });
  t.ok("remove with too small an LP drop is NOT verified", small.status !== "verified");
}

// ---- D. Wallet change: an attempt stays attached to the wallet that signed it ----
reset();
{
  const fields = (wallet) => ({ wallet, mint: "MINT1", tokenAccount: "ATA", name: "Tok", symbol: "TK", supply: "1", decimals: 9, mintRevoked: false, freezeRevoked: false, metadataAttached: false, updateRevoked: false });
  const tx = {};
  const sign = async () => ({ signature: new Uint8Array(64).fill(1) });
  // Disconnect during the signing step: nothing was submitted, so nothing may be left behind.
  const disc = async () => { throw new R.StageError("signing", "Wallet disconnected", { submitted: false }); };
  let e = await fails(T.submitAndVerifyToken({ connection: conn(), transaction: tx, signTransaction: sign, signSendConfirm: disc, attemptFields: fields(WA), blockhash: "BH", programId: "P", timeoutMs: 100 }));
  t.ok("disconnect while signing: error reported, no recovery record, nothing blocks", e && T.getAttempts(WA).length === 0 && T.getUnresolvedAttempt(WA) === null);
  // Uncertain submission: wallet A's record stays on wallet A.
  const uncertain = async ({ onSubmitted }) => { onSubmitted("SIGX", "BH"); throw new R.StageError("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }); };
  e = await fails(T.submitAndVerifyToken({ connection: conn({ status: null }), transaction: tx, signTransaction: sign, signSendConfirm: uncertain, attemptFields: fields(WA), blockhash: "BH", programId: "P", timeoutMs: 100 }));
  t.ok("uncertain submission recorded under the ORIGINAL wallet, not blocked-clear", e?.kind === "confirmation_timeout" && T.getUnresolvedAttempt(WA)?.signature === "SIGX");
  t.ok("a newly connected wallet is not shown (or credited with) that signature", T.getAttempts(WB).length === 0 && T.getUnresolvedAttempt(WB) === null);
  t.ok("reconnecting the original wallet finds it again, still unresolved (blocks a new creation)", T.getUnresolvedAttempt(WA)?.status === "submitted");
  // Same boundaries for pools, adds, removes and launches.
  A.saveAddAttempt(A.buildAddAttempt({ wallet: WA, poolId: "PX", lpMint: "L", signature: "S", blockhash: "B", plan: { lpRaw: 1n, capInRaw: 1n, capOtherRaw: 1n }, labels: {}, lpBefore: 0n, slippage: 1 }));
  M.saveRemoveAttempt(M.buildRemoveAttempt({ wallet: WA, poolId: "PX", lpMint: "L", signature: "S", blockhash: "B", plan: { burnRaw: 1n }, labels: {}, lpBefore: 1n, slippage: 1 }));
  P.savePoolRecord(PR.buildSubmittedRecord({ prepared: { poolId: "PX", lpMint: "L", programId: "C" }, owner: WA, cluster: "devnet", mint: "MX", signature: "S", blockhash: "B", solRaw: 1n, tokenDeposited: "1" }));
  L.startLaunch({ wallet: WA, mint: "MX", name: "n", symbol: "s", signature: "S", decimals: 9 });
  t.ok("add/remove/pool/launch records are all invisible to another wallet",
    A.getUnresolvedAdd(WB, "PX") === null && M.getUnresolvedRemove(WB, "PX") === null && P.loadPoolRecords().filter((r) => r.owner === WB).length === 0 && L.getActiveLaunch(WB) === null);
  t.ok("...and still present for the original wallet", A.getUnresolvedAdd(WA, "PX") && M.getUnresolvedRemove(WA, "PX") && L.getActiveLaunch(WA));
}

// ---- E. Network change: every store is keyed by cluster; another cluster's records are neither visible nor erased ----
reset();
{
  const foreign = [{ mint: "OLD", wallet: WA, cluster: "mainnet", status: "submitted", createdAt: 1 }];
  storage.set("balnex:token-attempts:v1:mainnet", JSON.stringify(foreign));
  T.saveAttempt(T.buildAttempt({ wallet: WA, mint: "NEW", tokenAccount: "A", signature: "S", blockhash: "B", name: "n", symbol: "s", supply: "1", decimals: 9, mintRevoked: false, freezeRevoked: false, metadataAttached: false, updateRevoked: false }));
  A.saveAddAttempt(A.buildAddAttempt({ wallet: WA, poolId: "P", lpMint: "L", signature: "S", blockhash: "B", plan: { lpRaw: 1n, capInRaw: 1n, capOtherRaw: 1n }, labels: {}, lpBefore: 0n, slippage: 1 }));
  M.saveRemoveAttempt(M.buildRemoveAttempt({ wallet: WA, poolId: "P", lpMint: "L", signature: "S", blockhash: "B", plan: { burnRaw: 1n }, labels: {}, lpBefore: 1n, slippage: 1 }));
  P.savePoolRecord(PR.buildSubmittedRecord({ prepared: { poolId: "P", lpMint: "L", programId: "C" }, owner: WA, cluster: "devnet", mint: "M", signature: "S", blockhash: "B", solRaw: 1n, tokenDeposited: "1" }));
  L.startLaunch({ wallet: WA, mint: "M", name: "n", symbol: "s", signature: "S", decimals: 9 });
  const keys = [...storage.keys()].filter((k) => k.startsWith("balnex:") && !k.endsWith(":mainnet"));
  t.ok("every attempt/pool/launch store is namespaced by cluster", keys.length >= 5 && keys.every((k) => k.endsWith(":devnet")), keys.join());
  t.ok("a Mainnet attempt is not visible on Devnet and is not blocking there", T.getAttempts(WA).every((r) => r.mint !== "OLD"));
  t.ok("saving on Devnet leaves the Mainnet record untouched", storage.get("balnex:token-attempts:v1:mainnet") === JSON.stringify(foreign));
}
t.done("lifecycle (all mocked; not live-chain evidence)");
