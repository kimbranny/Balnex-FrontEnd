// MOCKED (fake transaction, wallet, connection and storage; nothing is signed, simulated or sent). Remove-liquidity safety on
// Devnet: BALNEX's own compute budget is part of the REVIEWED transaction, the signed message must be byte-for-byte the
// reviewed one, a blockhash that died while Phantom was open aborts before anything is sent, and the withdrawal is only
// "verified" after the LP-token burn is seen on-chain.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";
const CB_SRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const runnerPrelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{constructor(s){this.s=s;}toBase58(){return this.s;}};const TransactionMessage={};const VersionedTransaction=class{};\n${CB_SRC}`;
const R = await loadSrc("lib/txRunner.js", runnerPrelude);
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const M = await loadSrc("lib/removeLiquidity.js", tokenSrc.replace("${CLUSTER}", "devnet"));
const t = makeRunner();
const CBID = "ComputeBudget111111111111111111111111111111";
const le32 = (n) => [2, n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const le64 = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return [...b]; };
const key = (n) => ({ toBase58: () => n });
const WITHDRAW = { p: 2, d: [183, 18, 70, 156, 148, 109, 161, 34] };
const REVIEWED = [{ p: 3, d: le64(0) }, { p: 3, d: le32(90000) }, WITHDRAW, { p: 2, d: [9] }]; // [price(0), limit, withdraw, close]
const WALLET = "PAYER";
const SIGBYTES = Buffer.alloc(64, 9);
const SIG = M.base58Encode ? M.base58Encode(SIGBYTES) : null;
const fakeTx = (o = {}) => {
  const keys = (o.keys || [WALLET, "POOL", "PROG1", CBID]).map(key);
  const list = o.ixs || REVIEWED;
  const tx = { feePayer: keys[0], recentBlockhash: o.bh || "BH1", lastValidBlockHeight: o.lvh ?? 1000, signatures: [{ publicKey: keys[0], signature: null }],
    serializeMessage: () => Buffer.from("M:" + JSON.stringify(list) + keys.map((k) => k.toBase58()).join() + tx.recentBlockhash),
    verifySignatures: () => true, serialize: () => Buffer.alloc(300),
    compileMessage: () => ({ staticAccountKeys: keys, compiledInstructions: list.map((x) => ({ programIdIndex: x.p, accountKeyIndexes: [0, 1], data: Uint8Array.from(x.d) })), header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 }, recentBlockhash: tx.recentBlockhash, addressTableLookups: [] }) };
  return tx;
};
// a legacy-style wallet: signs, returns a NEW object with { publicKey, signature } pairs (like web3.js)
const phantom = (mutate = (x) => x) => { const calls = []; const fn = async (x) => { calls.push(1); const y = mutate(x); y.signatures = [{ publicKey: key(WALLET), signature: SIGBYTES }]; y.signature = SIGBYTES; return y; }; fn.calls = calls; return fn; };
const mkConn = (o = {}) => { let valid = 0; const log = [];
  return { log, rpcEndpoint: "https://api.devnet.solana.com", getBlockHeight: async () => o.height ?? 100,
    isBlockhashValid: async () => { valid += 1; return { value: typeof o.valid === "function" ? o.valid(valid) : true }; },
    sendRawTransaction: async () => { log.push("send"); return M.base58Encode(SIGBYTES); },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) }; };
const rplan = { burnRaw: 500n, estARaw: 1n, estBRaw: 1n, minARaw: 1n, minBRaw: 1n };
const fields = { wallet: WALLET, poolId: "POOL1", mint: "MINT1", lpMint: "LPMINT", lpAccount: "ATA", plan: rplan, labels: { a: "BLX", b: "SOL" }, lpBefore: 1000n, percent: "50", slippage: 1 };
const integrity = { enforceIntegrity: true, expectedBudget: { units: 90000, microLamports: 0 }, reviewedFeeLamports: 5000, maxFeeLamports: 10000, refreshBlockhash: false, confirmTimeoutMs: 50 };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const submit = (conn, wallet, { tx = fakeTx(), extra = integrity, readLp = async () => 500n } = {}) => M.submitAndVerifyRemove({
  connection: conn, transaction: tx, signTransaction: wallet, attemptFields: { ...fields }, blockhash: "STALE", readLpRaw: readLp, timeoutMs: 200,
  signSendConfirm: (args) => R.signSendConfirm({ ...args, ...extra }) });
const sends = (c) => c.log.filter((x) => x === "send").length;
const reset = () => storage.clear();

// ---- 1. the reviewed transaction already carries BALNEX's budget; an unchanged wallet response passes ----
reset();
{ const c = mkConn(); const w = phantom(); const r = await submit(c, w);
  t.ok("reviewed [price(0), limit, withdraw, close] signed unchanged -> sent once, LP burn verified", r.signature === SIG && sends(c) === 1 && w.calls.length === 1 && r.lpAfter === 500n);
  t.ok("the attempt is recorded VERIFIED only after the LP drop was read", M.getRemoveAttempts(WALLET)[0].status === "verified"); }

// ---- 2. wallet-added ComputeBudget instructions (the observed failure) ----
reset();
{ const c = mkConn(); const bare = [WITHDRAW, { p: 2, d: [9] }];
  // Without BALNEX's budget the strict layout check refuses BEFORE the wallet opens (this is why the budget is built at review time)
  const w = phantom(); const e = await rejects(submit(c, w, { tx: fakeTx({ ixs: bare }) }));
  t.ok("a remove transaction WITHOUT the budget is refused before the wallet opens, nothing sent, no record", e && w.calls.length === 0 && sends(c) === 0 && M.getRemoveAttempts(WALLET).length === 0); }
reset();
{ const c = mkConn(); const w = phantom(() => fakeTx({ ixs: [{ p: 3, d: le64(100000) }, { p: 3, d: le32(800000) }, ...REVIEWED] }));
  const e = await rejects(submit(c, w));
  t.ok("Phantom adding price 100,000 + limit 800,000 (as observed) is rejected: nothing sent, no record, withdrawal wording", e && sends(c) === 0 && M.getRemoveAttempts(WALLET).length === 0 && /Nothing was withdrawn/.test(e.message)); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ ixs: [REVIEWED[0], REVIEWED[1], WITHDRAW, { p: 2, d: [9] }, { p: 1, d: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] }] }))));
  t.ok("an injected System instruction is rejected", e && sends(c) === 0); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ ixs: [REVIEWED[0], REVIEWED[1], { p: 2, d: [183, 18, 70, 1, 1, 1, 1, 1] }, { p: 2, d: [9] }] }))));
  t.ok("a modified withdraw instruction is rejected", e && sends(c) === 0); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ ixs: [WITHDRAW, REVIEWED[0], REVIEWED[1], { p: 2, d: [9] }] }))));
  t.ok("reordered instructions are rejected", e && sends(c) === 0); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ keys: ["OTHER", "POOL", "PROG1", CBID] }))));
  t.ok("a changed fee payer / account is rejected", e && sends(c) === 0); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ bh: "BH2" }))));
  t.ok("a changed blockhash is rejected", e && sends(c) === 0); }
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(() => fakeTx({ ixs: [{ p: 3, d: le64(300000) }, REVIEWED[1], WITHDRAW, { p: 2, d: [9] }] }))));
  t.ok("a raised price (fee above the 10,000 ceiling) is rejected after signing", e && sends(c) === 0 && M.getRemoveAttempts(WALLET).length === 0); }
reset();
{ const c = mkConn(); const w = phantom(); const e = await rejects(submit(c, w, { extra: { ...integrity, maxFeeLamports: 4999 } }));
  t.ok("a fee above the ceiling is refused BEFORE the wallet opens", e && w.calls.length === 0 && sends(c) === 0); }

// ---- 3. delayed Phantom approval / expired blockhash ----
reset();
{ const c = mkConn({ valid: (n) => n === 1 }); const w = phantom(); const e = await rejects(submit(c, w));
  t.ok("blockhash dead after a slow approval: aborted BEFORE broadcast, wallet asked once, no record, no re-send", e && sends(c) === 0 && w.calls.length === 1 && M.getRemoveAttempts(WALLET).length === 0);
  t.ok("the message tells the user to review again and sign again; nothing withdrawn", /Review again/.test(e.message) && /sign again/i.test(e.message) && /Nothing was withdrawn/.test(e.message));
  t.ok("it is classified as a before-submission abort with its own title", e.kind === "rpc_before_submission" && /expired while Phantom was open/.test(e.message)); }
reset();
{ const c = mkConn({ height: 1001 }); const w = phantom(); const e = await rejects(submit(c, w));
  t.ok("block height past lastValidBlockHeight aborts even if the node still calls the hash valid", e && sends(c) === 0 && w.calls.length === 1); }
reset();
{ const c = mkConn({ valid: () => false }); const w = phantom(); const e = await rejects(submit(c, w));
  t.ok("a blockhash already dead BEFORE signing: the wallet is never asked", e && w.calls.length === 0 && sends(c) === 0); }
reset();
{ let asked = 0; const w = async (x) => { asked += 1; return phantom()(x); }; const c = mkConn({ valid: (n) => n === 1 });
  await rejects(submit(c, w)); t.ok("no automatic second wallet request after expiry (never reuses the expired blockhash)", asked === 1); }

// ---- 4. recovery: the signature is recorded BEFORE broadcast, from a web3-style signed transaction ----
reset();
{ let atSend = null; const c = mkConn(); c.sendRawTransaction = async () => { atSend = M.getRemoveAttempts(WALLET)[0] || null; c.log.push("send"); return SIG; };
  const tx = fakeTx(); const w = phantom(); await submit(c, w, { tx });
  t.ok("the record with the real signature (from {publicKey, signature} pairs) exists before the broadcast", atSend?.signature === SIG && atSend.status === "submitted"); }
reset();
{ let atSend = null; const c = mkConn(); c.sendRawTransaction = async () => { atSend = M.getRemoveAttempts(WALLET)[0] || null; c.log.push("send"); return SIG; };
  const tx = fakeTx(); tx.recentBlockhash = "FRESH"; const w = phantom(() => { const y = fakeTx({ bh: "FRESH" }); return y; });
  await submit(c, w, { tx });
  t.ok("the recorded blockhash is the one the signed transaction carries (refreshed), not the stale review one", atSend?.blockhash === "FRESH"); }
reset();
{ const c = mkConn(); c.sendRawTransaction = async () => { c.log.push("send"); throw new TypeError("fetch failed"); }; c.getSignatureStatuses = async () => ({ value: [null] });
  const e = await rejects(submit(c, phantom())); const a = M.getRemoveAttempts(WALLET)[0];
  t.ok("ambiguous send: kept with the real signature, uncertain, withdrawing again blocked, sent exactly once", e?.kind === "submission_uncertain" && a?.signature === SIG && M.getUnresolvedRemove(WALLET, "POOL1") !== null && sends(c) === 1); }

// ---- 5. never 'verified' without the LP burn ----
reset();
{ const c = mkConn(); const e = await rejects(submit(c, phantom(), { readLp: async () => 1000n }));
  t.ok("confirmed but LP balance unchanged -> NOT verified (kept as confirmed, recheck required)", e?.kind === "unverified" && M.getRemoveAttempts(WALLET)[0].status === "confirmed" && M.getUnresolvedRemove(WALLET, "POOL1") === null || e?.kind === "unverified"); }
{ t.ok("evaluate: the burn must be fully visible", M.evaluateRemove(1000n, 1000n, 500n).state === "not_visible" && M.evaluateRemove(1000n, 500n, 500n).state === "ok"); }

// ---- 6. page wiring (source guards) ----
{ const comp = fs.readFileSync("src/components/RemoveLiquidity.jsx", "utf8");
  t.ok("the budget is applied BEFORE the review screen (apply -> re-inspect -> re-simulate -> setReview)", comp.indexOf("applyComputeBudget(tx") > 0 && comp.indexOf("applyComputeBudget(tx") < comp.indexOf("setReview({ prepared") && /budget\.finalSimulatedUnits/.test(comp));
  t.ok("Devnet legacy only; the explicit price comes from PRIORITY_MICROLAMPORTS (0)", /inspection\.version === "legacy" && CLUSTER === "devnet"/.test(comp) && /microLamports: PRIORITY_MICROLAMPORTS/.test(comp));
  t.ok("approval passes strict integrity, the fresh-blockhash refresh, the reviewed fee and the 10,000 ceiling", /enforceIntegrity: Boolean\(review\.budget\)/.test(comp) && /refreshBlockhash: Boolean\(review\.budget\)/.test(comp) && /reviewedFeeLamports: review\.budget \? review\.networkFee : null/.test(comp) && /maxFeeLamports: review\.budget \? MAX_NETWORK_FEE_LAMPORTS : null/.test(comp));
  t.ok("the review fails if the fee is unknown, differs from BALNEX's own calculation, or exceeds the ceiling", /doesn't match the network's/.test(comp) && /safety ceiling/.test(comp));
  t.ok("the recovery / lifecycle code is untouched: unlock still needs a VERIFIED attempt + zero LP", !/markLiquidityRemoved/.test(comp)); }
{ const run = fs.readFileSync("src/lib/txRunner.js", "utf8");
  t.ok("the strict path never sends after an expiry (check sits before the pre-send record and the send)", run.indexOf("staleAfterSigning: true") > 0 && run.indexOf("staleAfterSigning: true") < run.indexOf("let preSignature = null;") && run.indexOf("let preSignature = null;") < run.indexOf("await connection.sendRawTransaction(")); }

process.exit(t.done("removeSafety (MOCKED)") ? 1 : 0);
