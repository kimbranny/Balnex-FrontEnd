// MOCKED (fake connection / transaction objects; no RPC, wallet or chain). Proves the logic of: the fee estimate never being
// invented, legacy transactions being describable, and "Blockhash not found" being classified from numbers. It does NOT prove
// anything about Phantom mobile or a live RPC.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", prelude);
const D = await loadSrc("lib/txDiagnostics.js", "");
const t = makeRunner();
const k = (n) => ({ toBase58: () => n });

// ---- fee estimate ----
const legacyTx = (extra = {}) => ({ compileMessage: () => ({ fake: "legacy-message" }), recentBlockhash: "bh", ...extra });
{ const c = { getFeeForMessage: async () => ({ value: 5000 }) };
  t.ok("fee: returns the cluster's number", (await R.estimateNetworkFee(c, legacyTx())) === 5000); }
{ let n = 0; const c = { getFeeForMessage: async () => { n++; if (n === 1) throw new Error("rpc blip"); return { value: 12345 }; } };
  t.ok("fee: one retry after a transient RPC failure, then the real value (not a default)", (await R.estimateNetworkFee(c, legacyTx())) === 12345 && n === 2); }
for (const [name, c] of [["throws", { getFeeForMessage: async () => { throw new Error("Blockhash not found"); } }], ["returns null", { getFeeForMessage: async () => ({ value: null }) }]]) {
  let e; try { await R.estimateNetworkFee({ ...c, rpcEndpoint: "https://api.devnet.solana.com/?api-key=SECRET" }, legacyTx()); } catch (x) { e = x; }
  t.ok(`fee ${name}: fails visibly (prepare stage, nothing sent), no invented 5000`, e?.stage === "prepare" && e.details.submitted === false && e.details.feeEstimateFailed === true);
  t.ok(`fee ${name}: message names the endpoint host only, never the key`, /api\.devnet\.solana\.com/.test(e.message) && !/SECRET/.test(e.message)); }
{ let got; const c = { getFeeForMessage: async (m) => { got = m; return { value: 5000 }; } };
  await R.estimateNetworkFee(c, legacyTx());
  t.ok("fee: a legacy Transaction is compiled to a message first (the RPC gets a message, not a Transaction)", got?.fake === "legacy-message"); }
{ const src = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  t.ok("Create Pool: no hardcoded 5000 fee fallback, uses the shared estimator", !/networkFee = 5000/.test(src) && /estimateNetworkFee\(connection, tx\)/.test(src)); }

// ---- legacy transaction description (the 'addressTableLookups' exception) ----
const msg = (o = {}) => {
  const keys = [k("WALLET"), k("11111111111111111111111111111111")];
  return { staticAccountKeys: keys, compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [0], data: Uint8Array.from([0]) }], getAccountKeys: () => ({ length: 2, get: (i) => keys[i] }), isAccountSigner: (i) => i === 0, isAccountWritable: () => true, ...o };
};
const conn = (o = {}) => ({ getFeeForMessage: async () => { if (o.feeThrows) throw new Error("fee rpc down"); return { value: 5000 }; }, getMinimumBalanceForRentExemption: async () => 2039280, getAddressLookupTable: async () => ({ value: null }), getAccountInfo: async () => null });
{ const tx = { compileMessage: () => msg(), serialize: (opts) => { if (!opts) throw new Error("Signature verification failed"); return new Uint8Array(909); } };
  const r = await D.describeTransaction(conn(), tx, {});
  t.ok("legacy tx (no .message, no addressTableLookups): no exception", !r.error, r.error);
  t.ok("legacy tx: reported as legacy with no lookup tables", r.version === "legacy" && r.lookupTables.length === 0 && r.accountKeyCounts.fromLookupTables === 0);
  t.ok("legacy tx: serialized size measured without requiring signatures (909)", r.serializedBytes === 909);
  t.ok("legacy tx: RPC fee estimate present", r.rpcFeeEstimate?.ok === true && r.rpcFeeEstimate.lamports === 5000); }
{ const tx = { compileMessage: () => msg({ addressTableLookups: undefined }), serialize: () => new Uint8Array(1) };
  t.ok("message with addressTableLookups undefined is tolerated", !(await D.describeTransaction(conn(), tx, {})).error); }
{ const tx = { compileMessage: () => msg({ getAccountKeys: () => { throw new Error("decode boom"); } }), serialize: () => new Uint8Array(1) };
  const r = await D.describeTransaction(conn(), tx, {});
  t.ok("a decoding failure is reported AND the fee estimate is still captured", !!r.error && r.rpcFeeEstimate?.ok === true); }
{ const tx = { compileMessage: () => msg(), serialize: () => new Uint8Array(1) };
  const r = await D.describeTransaction(conn({ feeThrows: true }), tx, {});
  t.ok("fee RPC failure is recorded as a failure, never as a number", r.rpcFeeEstimate?.ok === false && /fee rpc down/.test(r.rpcFeeEstimate.error)); }
{ const v0 = { version: 0, message: msg({ addressTableLookups: [] }), serialize: () => new Uint8Array(700) };
  const r = await D.describeTransaction(conn(), v0, {});
  t.ok("versioned transactions still work", !r.error && r.version === 0 && r.serializedBytes === 700); }

// ---- "Blockhash not found" classification and the timeline ----
const mkTx = (o = {}) => ({ version: 0, message: { recentBlockhash: "bh" }, lastValidBlockHeight: o.lastValid ?? 1000, blockhashAcquiredAt: Date.now() - 30000, serialize: () => new Uint8Array(1) });
const subConn = (o = {}) => ({
  rpcEndpoint: "https://api.devnet.solana.com/secretpath?key=SECRET",
  isBlockhashValid: async () => ({ value: o.valid ?? true }),
  getBlockHeight: async () => o.height ?? 900,
  sendRawTransaction: async () => { throw new Error("Transaction simulation failed: Blockhash not found"); },
});
const run = async (o) => { try { await R.signSendConfirm({ connection: subConn(o), transaction: mkTx(o), signTransaction: async (x) => x }); } catch (e) { return e; } };
{ const e = await run({ height: 1200, valid: true });
  t.ok("height past lastValidBlockHeight => classified EXPIRED, not submitted", e.stage === "submission" && e.details.blockhashFailure === "expired" && e.details.submitted === false);
  t.ok("message explains expiry", /expired before the transaction reached the network/.test(e.message)); }
{ const e = await run({ height: 900, valid: true });
  t.ok("blockhash still valid on RPC => classified as RPC node disagreement", e.details.blockhashFailure === "rpc_disagrees" && /doesn't know it/.test(e.message)); }
{ const c = subConn({ height: 900 }); let n = 0; c.isBlockhashValid = async () => ({ value: ++n === 1 }); // valid at the pre-sign check, expired by submission
  let e; try { await R.signSendConfirm({ connection: c, transaction: mkTx(), signTransaction: async (x) => x }); } catch (x) { e = x; }
  t.ok("blockhash turned invalid on RPC by submission time => expired", e.details.blockhashFailure === "expired"); }
{ const t0 = mkTx(); const c = subConn(); c.isBlockhashValid = async () => { throw new Error("down"); }; c.getBlockHeight = async () => { throw new Error("down"); };
  let e; try { await R.signSendConfirm({ connection: c, transaction: t0, signTransaction: async (x) => x }); } catch (x) { e = x; }
  t.ok("no usable RPC data => 'unknown', never a guessed cause", e.details.blockhashFailure === "unknown"); }
{ const e = await run({ height: 1200 }); const tl = e.details.timeline;
  t.ok("timeline: endpoint host only (no path, no key)", tl.endpoint === "api.devnet.solana.com" && !JSON.stringify(e.details.timeline).includes("SECRET"));
  t.ok("timeline: blockhash, lastValidBlockHeight, heights, format, wallet method, age", tl.blockhash === "bh" && tl.lastValidBlockHeight === 1000 && tl.heightAtSignRequest === 1200 && tl.heightAtSubmit === 1200 && tl.transactionFormat === "v0" && tl.walletMethod === "signTransaction" && tl.ageAtSignRequestMs >= 30000 && !!tl.blockhashAcquiredAt && !!tl.signedAt); }
{ let e; try { await R.signSendConfirm({ connection: { ...subConn(), sendRawTransaction: async () => { throw new Error("custom program error: 0x1"); } }, transaction: mkTx(), signTransaction: async (x) => x }); } catch (x) { e = x; }
  t.ok("other submission errors are not mislabelled as blockhash problems", e.details.blockhashFailure === null && !/blockhash/i.test(e.message)); }
{ let e; try { await R.signSendConfirm({ connection: { ...subConn(), getBlockHeight: undefined }, transaction: mkTx(), signTransaction: async (x) => x }); } catch (x) { e = x; }
  t.ok("a connection without getBlockHeight still reports (height null)", e?.details.timeline.heightAtSubmit === null); }
{ const src = fs.readFileSync("src/lib/raydium.js", "utf8");
  t.ok("legacy blockhash acquisition time is recorded without touching instructions", /blockhashAcquiredAt = Date\.now\(\)/.test(src)); }
process.exit(t.done("mobileFeeBlockhash (MOCKED)") ? 1 : 0);
