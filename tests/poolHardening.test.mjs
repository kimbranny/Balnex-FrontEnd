// MOCKED (fake transaction, wallet, connection and storage; no RPC, no Phantom, nothing is ever sent). The three submission-path
// hardening fixes: (1) durable pre-send recovery record + reconciliation of an ambiguous send by the SAME signature,
// (2) an expired blockhash after signing stops before anything is sent, (3) strong on-chain pool verification before the
// lifecycle may advance. Plus reload recovery from persisted records.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const CB_SRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{constructor(s){this.s=s;}toBase58(){return this.s;}};const TransactionMessage={};const VersionedTransaction=class{};\n${CB_SRC}`;
const R = await loadSrc("lib/txRunner.js", prelude);
const t = makeRunner();
const CBID = "ComputeBudget111111111111111111111111111111";
const le32 = (n) => [2, n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const le64 = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return [...b]; };
const key = (n) => ({ toBase58: () => n });
const REVIEWED = [{ p: 3, d: le64(0) }, { p: 3, d: le32(250600) }, { p: 2, d: [1, 2, 3] }];
const SIGBYTES = Buffer.alloc(64, 7);
const SIG = R.encodeBase58(SIGBYTES);
const fakeTx = (o = {}) => {
  const keys = ["PAYER", "A", "PROG1", CBID].map(key);
  const tx = { feePayer: keys[0], recentBlockhash: "BH1", lastValidBlockHeight: o.lvh ?? 1000, signatures: [{ publicKey: keys[0], signature: null }],
    serializeMessage: () => Buffer.from("M:" + tx.recentBlockhash), verifySignatures: () => true, serialize: () => Buffer.alloc(300),
    compileMessage: () => ({ staticAccountKeys: keys, compiledInstructions: REVIEWED.map((x) => ({ programIdIndex: x.p, accountKeyIndexes: [0, 1], data: Uint8Array.from(x.d) })), header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 }, recentBlockhash: tx.recentBlockhash, addressTableLookups: [] }) };
  return tx;
};
const wallet = () => { const calls = []; const fn = async (x) => { calls.push(1); x.signatures = [{ publicKey: key("PAYER"), signature: SIGBYTES }]; x.signature = SIGBYTES; return x; }; fn.calls = calls; return fn; };
const mkConn = (o = {}) => {
  const log = []; let valid = 0;
  const conn = { rpcEndpoint: "https://api.devnet.solana.com", log,
    getBlockHeight: async () => o.height ?? 100,
    isBlockhashValid: async () => { valid += 1; const v = typeof o.valid === "function" ? o.valid(valid) : true; return { value: v }; },
    sendRawTransaction: async () => { log.push("send"); if (o.sendError) throw o.sendError; return o.returnSig ?? SIG; },
    getSignatureStatuses: async (sigs) => { log.push(`status:${sigs[0]}`); return { value: [o.status === undefined ? { confirmationStatus: "confirmed", err: null } : o.status] }; } };
  return conn;
};
const base = { enforceIntegrity: true, expectedBudget: { units: 250600, microLamports: 0 }, reviewedFeeLamports: 5000, maxFeeLamports: 10000, confirmTimeoutMs: 1 };
const run = async (conn, extra = {}, w = wallet()) => { let r = null, e = null; try { r = await R.signSendConfirm({ connection: conn, transaction: fakeTx(), signTransaction: w, ...base, ...extra }); } catch (x) { e = x; } return { r, e, w }; };
const sends = (conn) => conn.log.filter((x) => x === "send").length;

// ---- base58 / signature ----
t.ok("base58 encoder matches the known vector", R.encodeBase58(Buffer.from("Hello World!")) === "2NEpo7TZRRrLZSi2U" && R.encodeBase58([0, 0, 1]) === "112");
t.ok("signatureOf reads the first signature of a signed transaction and rejects empty/zero ones", R.signatureOf({ signature: SIGBYTES }) === SIG && R.signatureOf({ signature: Buffer.alloc(64) }) === null && R.signatureOf({ signature: null }) === null && R.signatureOf({}) === null);

// ---- Fix 1: durable pre-send record ----
{ const conn = mkConn(); const order = []; const seen = [];
  const { r, e } = await run(conn, { onBeforeSend: (x) => { order.push(conn.log.length === 0 ? "record-before-send" : "record-after-send"); seen.push(x); }, confirmTimeoutMs: 90000 });
  t.ok("the recovery hook runs BEFORE the broadcast and receives signature, blockhash and lastValidBlockHeight", !e && order[0] === "record-before-send" && seen[0].signature === SIG && seen[0].blockhash === "BH1" && seen[0].lastValidBlockHeight === 1000);
  t.ok("normal path still succeeds with exactly one send", r?.signature === SIG && sends(conn) === 1); }
{ const conn = mkConn(); const { e, w } = await run(conn, { onBeforeSend: () => { throw new Error("storage full"); } });
  t.ok("if the record can't be saved, NOTHING is broadcast", e?.details?.recoveryRecordFailed === true && e.details.submitted === false && sends(conn) === 0 && w.calls.length === 1); }
{ const conn = mkConn(); const { r } = await run(conn, { onBeforeSend: undefined, confirmTimeoutMs: 90000 });
  t.ok("callers without the hook (Add/Remove liquidity) behave exactly as before", r?.signature === SIG && sends(conn) === 1); }

// ---- Fix 1: ambiguous send errors are reconciled by the same signature, never re-sent ----
const timeout = () => Object.assign(new Error("fetch failed: ETIMEDOUT"), {});
{ const conn = mkConn({ sendError: timeout() }); let saved = 0;
  const { r, e } = await run(conn, { onBeforeSend: () => { saved += 1; }, confirmTimeoutMs: 90000 });
  t.ok("send times out but the transaction landed: reconciled by the same signature, success, exactly ONE send", !e && r.signature === SIG && sends(conn) === 1 && conn.log.includes(`status:${SIG}`) && r.timeline.ambiguousSend && saved === 1); }
{ const conn = mkConn({ sendError: timeout(), status: null }); const { e } = await run(conn, { onBeforeSend: () => {} });
  t.ok("send times out and the outcome is still unknown: reported as submitted/unknown, record kept, never re-sent", e?.details?.submitted === true && e.details.landed === "unknown" && e.details.signature === SIG && sends(conn) === 1); }
{ const conn = mkConn({ sendError: timeout(), status: { confirmationStatus: "confirmed", err: { InstructionError: [4, "Custom"] } } }); const { e } = await run(conn, { onBeforeSend: () => {}, confirmTimeoutMs: 90000 });
  t.ok("send times out, then the same signature shows an on-chain failure: reported as failed", e?.details?.landed === "failed" && e.details.signature === SIG && sends(conn) === 1); }
{ const conn = mkConn({ sendError: Object.assign(new Error("Transaction simulation failed: custom program error: 0x1"), { logs: ["Program log: boom"] }) }); let saved = 0;
  const { e } = await run(conn, { onBeforeSend: () => { saved += 1; } });
  t.ok("a definite node rejection (logs / simulation failed) is NOT treated as ambiguous: not submitted, no reconciliation", e?.details?.submitted === false && !conn.log.some((x) => x.startsWith("status:")) && sends(conn) === 1 && saved === 1); }
{ const conn = mkConn({ sendError: new Error("Blockhash not found") }); const { e } = await run(conn, { onBeforeSend: () => {} });
  t.ok("'Blockhash not found' is a definite rejection", e?.details?.submitted === false && !conn.log.some((x) => x.startsWith("status:"))); }
{ const conn = mkConn({ returnSig: "OTHERSIG" }); const { e } = await run(conn, { onBeforeSend: () => {} });
  t.ok("a different signature coming back from the network is flagged, not trusted", e?.details?.expectedSignature === SIG && e.details.submitted === true); }
t.ok("ambiguity classifier: timeouts/network/429/5xx ambiguous; simulation/blockhash/insufficient/logs definite", [new Error("timeout"), new Error("429 Too Many Requests"), new Error("503 Service Unavailable"), new Error("Failed to fetch"), new Error("socket hang up")].every((x) => R.isAmbiguousSendError(x)) && [new Error("Transaction simulation failed"), new Error("Blockhash not found"), new Error("insufficient funds for fee")].every((x) => !R.isAmbiguousSendError(x)) && !R.isAmbiguousSendError(new Error("x"), ["log"]));

// ---- Fix 2: expired blockhash after signing ----
{ const conn = mkConn({ valid: (n) => n === 1 }); let hooked = 0; // valid before signing, dead after
  const { e, w } = await run(conn, { onBeforeSend: () => { hooked += 1; } });
  t.ok("blockhash dead after signing: stops, nothing sent, no record, wallet asked once, user must act", e?.details?.staleAfterSigning === true && e.details.requiresUserAction === true && e.details.submitted === false && sends(conn) === 0 && hooked === 0 && w.calls.length === 1 && /sign again/i.test(e.message)); }
{ const conn = mkConn({ height: 1001 }); const { e } = await run(conn, { onBeforeSend: () => {} });
  t.ok("block height past lastValidBlockHeight counts as expired even if the node still says valid", e?.details?.staleAfterSigning === true && sends(conn) === 0); }
{ const conn = mkConn({ valid: () => null }); const { r } = await run(conn, { onBeforeSend: () => {}, confirmTimeoutMs: 90000 });
  t.ok("an unreadable validity check does not block (the node's own pre-send check is the backstop)", r?.signature === SIG); }
{ let n = 0; const conn = mkConn({ valid: (k) => k === 1 }); const w = async (x) => { n += 1; x.signatures = [{ publicKey: key("PAYER"), signature: SIGBYTES }]; x.signature = SIGBYTES; return x; };
  await run(conn, {}, w); t.ok("no automatic second wallet request after expiry", n === 1); }
{ const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  t.ok("the page drops the stale review on expiry (user taps Review pool cost again); nothing auto-rebuilds", /staleAfterSigning\) setPlan\(null\)/.test(page) && !/staleAfterSigning[\s\S]{0,120}buildCreatePlan/.test(page)); }

// ---- Fix 3: strong pool verification ----
const OWNER = "CPMMPROG", AUTH = "AUTH", WSOL = "WSOL", TOKEN = "TOKEN";
const EXP = { creator: "PAYER", config: "CFG", authority: AUTH, poolId: "POOL", mintA: WSOL, mintB: TOKEN, lpMint: "LP", vaultA: "VA", vaultB: "VB", tokenMint: TOKEN, wsolMint: WSOL, solRaw: "200000000", tokenRaw: "900000000000000000" };
const state = (o = {}) => ({ creator: "PAYER", config: "CFG", mintA: WSOL, mintB: TOKEN, lpMint: "LP", vaultA: "VA", vaultB: "VB", lpSupplyRaw: 5n, ...o });
const vaultInfo = { VA: { mint: WSOL, owner: AUTH, tokenAmount: { amount: "200000000" } }, VB: { mint: TOKEN, owner: AUTH, tokenAmount: { amount: "900000000000000000" } } };
const vconn = (o = {}) => ({ getAccountInfo: async () => (o.noAccount ? null : { owner: key(o.owner || OWNER), data: Buffer.alloc(400) }),
  getParsedAccountInfo: async (pk) => ({ value: { data: { parsed: { info: (o.vaults || vaultInfo)[pk.toBase58()] } } } }),
  getTokenSupply: async () => ({ value: { amount: o.supply ?? "1000" } }) });
const sv = async (conn, expected = EXP, decode = () => state()) => { try { return { r: await R.verifyPoolStrong({ connection: conn, programId: OWNER, expected, decodePool: decode, signature: "S", attempts: 3, delayMs: 0 }), e: null }; } catch (e) { return { r: null, e }; } };
{ const { r, e } = await sv(vconn()); t.ok("a correct pool passes: owner, creator, mints, LP mint, vaults, reserves, LP supply, deposit match", !e && r.ok === true && r.depositMatch === true && r.reserveA === "200000000" && r.lpSupply === "1000"); }
{ const { e } = await sv(vconn({ owner: "SOMEONE" })); t.ok("wrong program owner is rejected", e?.details?.mismatch === true && /CPMM program/.test(e.message)); }
{ const { e } = await sv(vconn(), EXP, () => state({ mintB: "OTHER" })); t.ok("wrong token mint is rejected", e?.details?.mismatch === true && /mints/.test(e.message)); }
{ const { e } = await sv(vconn(), EXP, () => state({ vaultB: "EVIL" })); t.ok("wrong vault address is rejected", e?.details?.mismatch === true && /vault addresses/.test(e.message)); }
{ const { e } = await sv(vconn(), EXP, () => state({ lpMint: "LPX" })); t.ok("wrong LP mint is rejected", e?.details?.mismatch === true); }
{ const { e } = await sv(vconn(), EXP, () => state({ creator: "OTHER" })); t.ok("wrong creator is rejected", e?.details?.mismatch === true); }
{ const { e } = await sv(vconn(), EXP, () => state({ config: "OTHERCFG" })); t.ok("a different AMM config is rejected", e?.details?.mismatch === true && /AMM config/.test(e.message)); }
{ const { e } = await sv(vconn(), { ...EXP, config: undefined }); t.ok("an expectation without the AMM config refuses to verify", e?.details?.mismatch === false); }
{ const { e } = await sv(vconn({ vaults: { ...vaultInfo, VA: { ...vaultInfo.VA, owner: "EVIL" } } })); t.ok("a vault not owned by the pool authority is rejected", e?.details?.mismatch === true && /authority/.test(e.message)); }
{ const { e } = await sv(vconn({ vaults: { ...vaultInfo, VB: { ...vaultInfo.VB, mint: "OTHER" } } })); t.ok("a vault holding the wrong token is rejected", e?.details?.mismatch === true); }
{ const { e } = await sv(vconn({ vaults: { ...vaultInfo, VA: { ...vaultInfo.VA, tokenAmount: { amount: "0" } } } })); t.ok("an empty reserve is rejected", e?.details?.mismatch === true && /empty reserve/.test(e.message)); }
{ const { e } = await sv(vconn({ supply: "0" })); t.ok("zero LP supply on the LP mint is rejected", e?.details?.mismatch === true && /LP supply/.test(e.message)); }
{ const { e } = await sv(vconn(), EXP, () => state({ lpSupplyRaw: 0n })); t.ok("zero LP supply in the pool state is rejected", e?.details?.mismatch === true); }
{ const { r } = await sv(vconn({ vaults: { ...vaultInfo, VA: { ...vaultInfo.VA, tokenAmount: { amount: "200000001" } } } })); t.ok("reserves that moved after creation (a trade) still pass but are reported as not matching the deposit", r?.ok === true && r.depositMatch === false); }
{ const { e } = await sv(vconn({ noAccount: true })); t.ok("a pool account that isn't visible is 'couldn't verify' (mismatch:false), never verified", e?.details?.mismatch === false && /isn't visible/.test(e.message)); }
{ const { e } = await sv(vconn(), EXP, () => { throw new Error("bad layout"); }); t.ok("an undecodable account is rejected", e?.details?.mismatch === true); }
{ const { e } = await sv(vconn(), { ...EXP, vaultA: undefined }); t.ok("incomplete expectations refuse to verify", e?.details?.mismatch === false); }
{ const c = { ...vconn(), getParsedAccountInfo: async () => { throw new Error("RPC down"); } }; const { e } = await sv(c); t.ok("an RPC failure while reading a vault is 'couldn't verify', not a pass", e?.details?.mismatch === false); }
{ const ix = [{ programId: key("X"), keys: [] }, { programId: key(OWNER), keys: Array.from({ length: 20 }, (_, i) => ({ pubkey: key(`K${i}`) })) }];
  const x = R.expectedPoolFromInstructions(ix, OWNER);
  t.ok("expected pool is read from the CPMM instruction's accounts (creator 0, authority 2, pool 3, mints 4/5, LP 6, vaults 10/11)", x.creator === "K0" && x.config === "K1" && x.authority === "K2" && x.poolId === "K3" && x.mintA === "K4" && x.mintB === "K5" && x.lpMint === "K6" && x.vaultA === "K10" && x.vaultB === "K11" && R.expectedPoolFromInstructions([], OWNER) === null); }

// ---- Lifecycle ordering in the page (source guards) ----
{ const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  const h = page.slice(page.indexOf("async function handleConfirmPool"), page.indexOf("if (!connected) {", page.indexOf("async function handleConfirmPool")));
  const iStrong = h.indexOf("await verifyPoolStrong("), iSave = h.indexOf("savePoolRecord(record)"), iLife = h.indexOf("markLiquidityCreated(");
  t.ok("lifecycle advances only AFTER the strong check: verifyPoolStrong < savePoolRecord(verified) < markLiquidityCreated", iStrong > 0 && iStrong < iSave && iSave < iLife);
  t.ok("a failed strong check throws before any lifecycle call (the catch block never marks liquidity_created)", !h.slice(h.lastIndexOf("} catch (err) {")).includes("markLiquidityCreated"));
  t.ok("the pre-send record is saved through the read-back function and carries lastValidBlockHeight and the expected pool", /onBeforeSend: CLUSTER === "devnet"[\s\S]{0,700}savePoolRecordDurably\(/.test(h) && /lastValidBlockHeight,\s*\n\s*expectedPool,/.test(h));
  t.ok("the reload verifier is given the strong check", /strongVerify: CLUSTER === "devnet" \? \(args\) => verifyPoolStrong\(\{ \.\.\.args, decodePool: decodePoolState \}\) : null/.test(page));
  t.ok("Create Pool's existing controls remain (same button label, one wallet request path)", /Confirm and open wallet/.test(page) && /ONE wallet request/.test(page)); }

// ---- Reload recovery (fake storage; a second module instance = a page reload) ----
const recoverySrc = fs.readFileSync("src/lib/poolRecovery.js", "utf8").replace(/^export /gm, "");
const mkPools = () => loadSrc("lib/pools.js", `const PublicKey = class {}; const fetchPool = async () => {}; const getAssociatedTokenAddressSync = () => {}; const lpAccountView = () => {}; ${recoverySrc}`);
{ const P1 = await mkPools();
  const rec = { ...JSON.parse(JSON.stringify({ poolId: "POOL", owner: "W1", cluster: "devnet", mint: "MINT", signature: SIG, blockhash: "BH1", lastValidBlockHeight: 1000, lpMint: "LP", solDeposited: "200000000", tokenDeposited: "1000", createdAt: 1, recovery: "submitted", expectedPool: EXP })) };
  const saved = P1.savePoolRecordDurably(rec);
  t.ok("durable save returns the record read back from storage", saved.signature === SIG && saved.blockhash === "BH1" && saved.lastValidBlockHeight === 1000 && saved.poolId === "POOL");
  const P2 = await mkPools(); // "page reload": a fresh module instance reading the same storage
  const back = P2.loadPoolRecords().find((r) => r.poolId === "POOL");
  t.ok("after a reload the record is still there with signature, pool, blockhash, lastValidBlockHeight, expected pool", back && back.signature === SIG && back.lastValidBlockHeight === 1000 && back.expectedPool.vaultA === "VA" && back.recovery === "submitted");
  const sconn = (status, valid) => ({ getSignatureStatuses: async () => ({ value: [status] }), isBlockhashValid: async () => ({ value: valid }) });
  t.ok("reload + the same signature confirmed on-chain -> 'confirmed' (pool account may just not be visible yet)", /confirmed/.test((await P2.checkSubmittedRecord(sconn({ confirmationStatus: "confirmed" }, true), back)).message));
  const pending = await P2.checkSubmittedRecord(sconn(null, true), back);
  t.ok("reload + no status + blockhash still valid -> pending: a new build stays blocked", /may still land/.test(pending.message) && pending.signature === SIG);
  const expired = await P2.checkSubmittedRecord(sconn(null, false), back);
  t.ok("reload + no status + blockhash dead -> expired: only then may a rebuild happen", expired.status === "expired");
  t.ok("reload + on-chain failure -> failed", (await P2.checkSubmittedRecord(sconn({ err: { InstructionError: [4, "x"] } }, true), back)).status === "failed");
  const lookups = []; await P2.checkSubmittedRecord({ getSignatureStatuses: async (s) => { lookups.push(s[0]); return { value: [null] }; }, isBlockhashValid: async () => ({ value: true }) }, back);
  t.ok("reconciliation looks up exactly the recorded signature and never rebroadcasts", lookups.length === 1 && lookups[0] === SIG);
  t.ok("a pending record blocks rebuilding; failed/expired allow it", !/mayRebuildAfter\(\s*\)/.test(recoverySrc) && recoverySrc.includes('status === "failed" || status === "expired"')); }
{ // storage that refuses writes
  const P = await mkPools(); const orig = globalThis.localStorage; const bad = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem() {} };
  globalThis.localStorage = bad; let threw = false; try { P.savePoolRecordDurably({ poolId: "P2", owner: "W", cluster: "devnet", mint: "M", signature: "S2" }); } catch { threw = true; } globalThis.localStorage = orig;
  t.ok("storage that refuses the write makes the durable save throw (so nothing is broadcast)", threw); }
{ const src = fs.readFileSync("src/lib/pools.js", "utf8");
  t.ok("verifyPool applies the strong check to records that carry expectedPool and reports mismatch as invalid", /plan === "run"/.test(src) && /"invalid"/.test(src) && /strongCheckPlan\(record/.test(src)); }

// ---- expectedPool guard: submission and reload lifecycle advancement ----
{ const RC = await loadSrc("lib/poolRecovery.js");
  const sub = { recovery: "submitted", signature: "S" }; const withExp = { ...sub, expectedPool: EXP }; const verifiedWithExp = { expectedPool: EXP };
  t.ok("reload gate: Devnet recovery record WITHOUT expectedPool is blocked", RC.strongCheckPlan(sub, { requireStrong: true, hasStrongVerifier: true }) === "blocked-no-expected-pool");
  t.ok("reload gate: a record WITH expectedPool must run the strong check", RC.strongCheckPlan(withExp, { requireStrong: true, hasStrongVerifier: true }) === "run" && RC.strongCheckPlan(verifiedWithExp, { hasStrongVerifier: true }) === "run");
  t.ok("reload gate: expectedPool but no verifier supplied fails closed", RC.strongCheckPlan(withExp, { requireStrong: true, hasStrongVerifier: false }) === "blocked-no-verifier");
  t.ok("reload gate: Mainnet / older / discovered records are unchanged (skip)", RC.strongCheckPlan(sub, { requireStrong: false, hasStrongVerifier: false }) === "skip" && RC.strongCheckPlan({ discovered: true }, { requireStrong: true, hasStrongVerifier: true }) === "skip" && RC.strongCheckPlan({ poolId: "P" }, { requireStrong: true }) === "skip");
  const pools = fs.readFileSync("src/lib/pools.js", "utf8");
  t.ok("verifyPool applies the gate right before returning 'verified'", pools.indexOf("strongCheckPlan(record") > 0 && pools.indexOf("strongCheckPlan(record") < pools.indexOf('return { status: "verified", ...base }') && /blocked-no-expected-pool/.test(pools));
  const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  t.ok("the lifecycle effect also refuses a Devnet recovery record without expectedPool", /CLUSTER === "devnet" && isRecoveryRecord\(rec\) && !rec\.expectedPool\) return;/.test(page));
  t.ok("submission: the wallet is never opened and nothing is sent without a recognisable pool instruction (Devnet)", /no recognisable pool instruction, so it can't be verified afterwards/.test(page) && /if \(!expectedPool\) throw new Error\("the reviewed transaction has no recognisable pool instruction"\)/.test(page));
  t.ok("the sign-and-send fallback's record also carries expectedPool on Devnet", /expectedPool: CLUSTER === "devnet" \? expectedPoolFromInstructions/.test(page));
  t.ok("Mainnet unchanged: pre-send hook, strong block, reload verifier and gate are all Devnet-only", /onBeforeSend: CLUSTER === "devnet"/.test(page) && /if \(CLUSTER === "devnet"\) \{\s*const expectedPool/.test(page) && /strongVerify: CLUSTER === "devnet"/.test(page) && /requireStrong: CLUSTER === "devnet"/.test(page));
  // merge keeps expectedPool when the verified record (which lacks it) replaces the submitted one
  const P = await mkPools(); const base = { poolId: "PM", owner: "WM", cluster: "devnet", mint: "MM", signature: "SM", lpMint: "L", createdAt: 1 };
  P.savePoolRecord({ ...base, recovery: "submitted", expectedPool: EXP }); P.savePoolRecord({ ...base, createdAt: 2 });
  const merged = P.loadPoolRecords().find((r) => r.poolId === "PM");
  t.ok("saving the verified record keeps expectedPool from the submitted one (later reloads still strong-verify)", merged.expectedPool?.vaultA === "VA"); }

process.exit(t.done("poolHardening (MOCKED)") ? 1 : 0);
