// MOCKED (fake transaction, wallet and connection; no RPC, no Phantom, nothing is ever sent). Proves the real-pool-transaction
// sign-only diagnostic (txRunner.signOnlyVerify): it asks the wallet once, verifies the result as strictly as Create Pool, and can
// never broadcast, both structurally (source) and behaviourally (a connection that throws on anything send-like).
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const CB_SRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};\n${CB_SRC}`;
const R = await loadSrc("lib/txRunner.js", prelude);
const t = makeRunner();
const CBID = "ComputeBudget111111111111111111111111111111";
const le32 = (n) => [2, n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const le64 = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return [...b]; };
const key = (n) => ({ toBase58: () => n });
const KEYS = ["PAYER", "A", "PROG1", CBID];
const REVIEWED = [{ p: 3, d: le64(0) }, { p: 3, d: le32(250600) }, { p: 2, d: [1, 2, 3] }]; // [price(0), limit, pool ix]
const fakeTx = (o = {}) => {
  const keys = (o.keys || KEYS).map(key);
  const list = o.ixs || REVIEWED;
  const compiled = list.map((x) => ({ programIdIndex: x.p, accountKeyIndexes: [0, 1], data: Uint8Array.from(x.d) }));
  const tx = { feePayer: keys[0], recentBlockhash: o.bh || "BH1", signatures: [{ publicKey: keys[0], signature: o.signed ? Buffer.alloc(64, 1) : null }],
    serializeMessage: () => Buffer.from("M:" + JSON.stringify(list) + keys.map((k) => k.toBase58()).join() + tx.recentBlockhash),
    verifySignatures: (requireAll) => (o.badSig ? false : requireAll ? !!tx.signatures[0].signature : true), serialize: () => Buffer.alloc(300),
    compileMessage: () => ({ staticAccountKeys: keys, compiledInstructions: compiled, header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 }, recentBlockhash: tx.recentBlockhash, addressTableLookups: [] }) };
  return tx;
};
// A connection that records EVERY property read and throws on anything send-like, so a call to a broadcast function would fail loudly.
const spyConn = ({ validAfter = true } = {}) => {
  const touched = []; let validCalls = 0;
  const base = { rpcEndpoint: "https://api.devnet.solana.com", getBlockHeight: async () => 100,
    isBlockhashValid: async () => { validCalls += 1; return { value: validCalls === 1 ? true : validAfter }; } };
  const conn = new Proxy(base, { get(target, prop) { touched.push(String(prop)); if (/send|broadcast|simulate/i.test(String(prop))) throw new Error(`BROADCAST FUNCTION TOUCHED: ${String(prop)}`); return target[prop]; } });
  return { conn, touched };
};
const okWallet = () => { const calls = []; const fn = async (x) => { calls.push(1); x.signatures = [{ publicKey: key("PAYER"), signature: Buffer.alloc(64, 1) }]; return x; }; fn.calls = calls; return fn; };
const base = { expectedBudget: { units: 250600, microLamports: 0 }, reviewedFeeLamports: 5000, maxFeeLamports: 10000, refreshBlockhash: false };
const go = async (tx, wallet, extra = {}, connOpts = {}) => { const { conn, touched } = spyConn(connOpts); const r = await R.signOnlyVerify({ connection: conn, transaction: tx, signTransaction: wallet, ...base, ...extra }); return { r, touched }; };
const sendLike = (touched) => touched.filter((x) => /send|broadcast|simulate/i.test(x));

// ---- 1. success: signs once, fully reported, no broadcast function touched ----
{ const w = okWallet(); const { r, touched } = await go(fakeTx(), w);
  t.ok("successful signing: ok, wallet asked exactly once", r.ok === true && w.calls.length === 1 && r.phantomSigned === true && r.failure === null);
  t.ok("byte-identical message, 3 / 3 instructions, fee 5,000 / 5,000, ceiling passed before and after, valid signature", r.messageByteIdentical === true && r.originalInstructionCount === 3 && r.signedInstructionCount === 3 && r.expectedFeeLamports === 5000 && r.actualFeeLamports === 5000 && r.feeCeilingPassedBeforeSigning === true && r.feeCeilingPassedAfterSigning === true && r.validSignatureReturned === true);
  t.ok("success never touches any broadcast/send/simulate function on the connection", sendLike(touched).length === 0 && r.broadcastAttempted === false);
  t.ok("the blockhash was re-checked after signing and was still valid", r.blockhashStillValidAfterSigning === true);
  t.ok("the signed transaction is not returned or kept in the report", !JSON.stringify(r).includes("serialize") && !("signedTransaction" in r)); }

// ---- 2. structural: send is unreachable by construction ----
{ const src = fs.readFileSync("src/lib/txRunner.js", "utf8");
  const start = src.indexOf("export async function signOnlyVerify");
  const body = src.slice(start).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  t.ok("signOnlyVerify exists and is the last function in the file", start > 0 && !/\nexport (async )?function /.test(src.slice(start + 10)));
  // (the only permitted occurrences are the report's own field name `broadcastAttempted`, which is a constant false)
  t.ok("its code contains no send / broadcast / sign-and-send / submit / simulate word at all", !/send|broadcast|signAndSend|submit|simulate/i.test(body.replace(/broadcastAttempted: false/g, "")) && (body.match(/broadcastAttempted/g) || []).length === 1);
  t.ok("its parameter list has no network-write function", !/sendTransaction|sendRawTransaction/.test(body.slice(0, body.indexOf("{ const report") > 0 ? body.indexOf("{ const report") : 400)));
  t.ok("the wallet is asked exactly once in it, through signTransaction only", (body.match(/await askWallet\(/g) || []).length === 1 && /const askWallet = signTransaction;/.test(body) && !/signAllTransactions|signMessage|signAndSend/.test(body));
  const create = src.slice(src.indexOf("async function signSendConfirmInner"), start);
  t.ok("Create Pool's path is unchanged: still exactly one sendRawTransaction and one wallet request", (create.match(/sendRawTransaction\(/g) || []).length === 1 && (create.match(/await signTransaction\(/g) || []).length === 1);
  const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  const h = page.slice(page.indexOf("async function handleSignOnlyPool"), page.indexOf("// Step 2: user confirmed the cost."));
  t.ok("the page handler uses signOnlyVerify only: no signSendConfirm, sendTransaction, sendRawTransaction, lifecycle or pool-record call", /signOnlyVerify\(/.test(h) && !/signSendConfirm|sendTransaction|sendRawTransaction|savePoolRecord|markLiquidityCreated|markPoolRecord/.test(h));
  t.ok("the handler signs a COPY, not the reviewed transaction", /Transaction\.from\(/.test(h) && /transaction: copy/.test(h));
  t.ok("the handler passes the 10,000 ceiling and the reviewed budget/fee", /maxFeeLamports: MAX_NETWORK_FEE_LAMPORTS/.test(h) && /reviewedFeeLamports: plan\.cost\.networkFee/.test(h) && /expectedBudget:/.test(h));
  t.ok("the Create Pool call site is unchanged (same arguments, strict checks still on)", /enforceIntegrity: !!active\.budget/.test(page) && /maxFeeLamports: active\.budget \? MAX_NETWORK_FEE_LAMPORTS : null/.test(page)); }

// ---- 3. rejection ----
{ const w = async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); }; const { r, touched } = await go(fakeTx(), w);
  t.ok("user rejection: reported as rejected, nothing signed, no broadcast", r.ok === false && r.failure.kind === "rejected" && r.phantomSigned === false && sendLike(touched).length === 0); }
{ const w = async () => { throw new Error("Unexpected error"); }; const { r } = await go(fakeTx(), w);
  t.ok("a wallet error is reported, not retried", r.ok === false && r.failure.kind === "wallet-error"); }
{ let n = 0; const w = async () => { n += 1; throw new Error("x"); }; await go(fakeTx(), w);
  t.ok("no automatic second wallet request after a failure", n === 1); }

// ---- 4. modified messages (each rejected, wallet asked once, no broadcast) ----
const modified = async (label, mutate, kind) => { const w = async (x) => { const y = mutate(x); y.signatures = [{ publicKey: key("PAYER"), signature: Buffer.alloc(64, 1) }]; return y; }; const { r, touched } = await go(fakeTx(), w);
  t.ok(label, r.ok === false && r.failure.kind === kind && r.messageByteIdentical === false && sendLike(touched).length === 0 && r.broadcastAttempted === false); return r; };
{ const r = await modified("Phantom-style added SetComputeUnitPrice(100,000) at index 0 is rejected as a changed message", () => fakeTx({ ixs: [{ p: 3, d: le64(100000) }, ...REVIEWED] }), "message-changed");
  t.ok("...and the report shows 3 -> 4 instructions and the added instruction decoded", r.originalInstructionCount === 3 && r.signedInstructionCount === 4 && r.diff.changes.instructionsAdded.length === 1 && r.diff.changes.instructionsAdded[0].dataHexPrefix === "03a086010000000000"); }
{ // the ceiling on the SIGNED message: a wallet that replaces BALNEX's price with a large one (same instruction count)
  const r = await modified("a wallet that raises the explicit price to 160,000 is rejected by the ceiling (priority 40,096 lamports)", () => fakeTx({ ixs: [{ p: 3, d: le64(160000) }, REVIEWED[1], REVIEWED[2]] }), "fee-ceiling-after-signing");
  t.ok("...ceiling flag false after signing, actual fee 45,096", r.feeCeilingPassedAfterSigning === false && r.actualFeeLamports === 45096 && r.feeCeilingPassedBeforeSigning === true); }
await modified("a small added price (1 micro-lamport) is still a changed message: rejected", () => fakeTx({ ixs: [{ p: 3, d: le64(1) }, ...REVIEWED] }), "message-changed");
await modified("an injected System Program instruction is rejected", () => fakeTx({ ixs: [...REVIEWED, { p: 1, d: [2, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0] }] }), "message-changed");
await modified("a modified pool instruction is rejected", () => fakeTx({ ixs: [REVIEWED[0], REVIEWED[1], { p: 2, d: [1, 2, 4] }] }), "message-changed");
await modified("multiple injected compute-budget instructions are rejected", () => fakeTx({ ixs: [{ p: 3, d: le64(5) }, { p: 3, d: le32(1) }, ...REVIEWED] }), "message-changed");
await modified("a changed fee payer is rejected", () => fakeTx({ keys: ["OTHER", "A", "PROG1", CBID] }), "message-changed");
await modified("a changed blockhash is rejected", () => fakeTx({ bh: "BH2" }), "message-changed");
await modified("re-ordered instructions are rejected", () => fakeTx({ ixs: [REVIEWED[2], REVIEWED[0], REVIEWED[1]] }), "message-changed");

// ---- 5. invalid or missing signature ----
{ const w = async () => fakeTx({ signed: false }); const { r } = await go(fakeTx(), w);
  t.ok("a missing signature is rejected", r.ok === false && r.failure.kind === "invalid-signature" && r.validSignatureReturned === false); }
{ const w = async () => fakeTx({ signed: true, badSig: true }); const { r } = await go(fakeTx(), w);
  t.ok("a signature that does not verify is rejected", r.ok === false && r.failure.kind === "invalid-signature" && r.validSignatureReturned === false); }
{ const w = async () => null; const { r } = await go(fakeTx(), w);
  t.ok("an empty wallet result is rejected", r.ok === false && r.failure.kind === "unreadable-result"); }

// ---- 6. fee ceiling and layout, enforced BEFORE the wallet opens ----
{ const w = okWallet(); const { r } = await go(fakeTx(), w, { maxFeeLamports: 4999 });
  t.ok("fee above the ceiling: wallet never asked", r.ok === false && r.failure.kind === "fee-ceiling-before-signing" && w.calls.length === 0 && r.feeCeilingPassedBeforeSigning === false); }
{ const w = okWallet(); const { r } = await go(fakeTx({ ixs: [{ p: 3, d: le64(200000) }, REVIEWED[1], REVIEWED[2]] }), w, { expectedBudget: { units: 250600, microLamports: 200000 }, reviewedFeeLamports: 55120 });
  t.ok("a BALNEX-built price whose fee exceeds 10,000 is refused before the wallet opens", r.ok === false && r.failure.kind === "fee-ceiling-before-signing" && w.calls.length === 0); }
{ const w = okWallet(); const { r } = await go(fakeTx({ ixs: [REVIEWED[1], REVIEWED[2]] }), w);
  t.ok("limit-only build: wallet never asked", r.ok === false && r.failure.kind === "budget-layout" && w.calls.length === 0); }
{ const w = okWallet(); const { r } = await go(fakeTx({ ixs: [REVIEWED[1], REVIEWED[0], REVIEWED[2]] }), w);
  t.ok("limit before price: wallet never asked", r.ok === false && r.failure.kind === "budget-layout" && w.calls.length === 0); }
{ const w = okWallet(); const { r } = await go(fakeTx(), w, { reviewedFeeLamports: 4000 });
  t.ok("fee differs from the reviewed fee: wallet never asked", r.ok === false && r.failure.kind === "fee-changed" && w.calls.length === 0); }
{ const w = okWallet(); const a = await go(fakeTx(), w, { expectedBudget: null }); const b = await go(fakeTx(), w, { maxFeeLamports: undefined }); const c = await go(fakeTx(), w, { reviewedFeeLamports: undefined });
  t.ok("missing budget / ceiling / reviewed fee: refused, wallet never asked", [a, b, c].every((x) => x.r.ok === false && x.r.failure.kind === "not-configured") && w.calls.length === 0); }
{ const w = okWallet(); const { r } = await go(fakeTx({ signed: true }), w);
  t.ok("an already-signed transaction is refused before the wallet opens", r.ok === false && r.failure.kind === "already-signed" && w.calls.length === 0); }
t.ok("the ceiling constant is 10,000", R.signOnlyVerify.length >= 0 && fs.readFileSync("src/lib/computeBudget.js", "utf8").includes("MAX_NETWORK_FEE_LAMPORTS = 10_000"));

// ---- 7. expired blockhash ----
{ const w = okWallet(); const { conn } = spyConn(); conn.isBlockhashValid = undefined; const c2 = { ...conn };
  const r = await R.signOnlyVerify({ connection: { rpcEndpoint: "x", isBlockhashValid: async () => ({ value: false }) }, transaction: fakeTx(), signTransaction: w, ...base });
  t.ok("expired BEFORE signing: wallet never asked, reported, no retry", r.ok === false && r.failure.kind === "blockhash-expired-before-signing" && w.calls.length === 0); }
{ const w = okWallet(); const { r, touched } = await go(fakeTx(), w, {}, { validAfter: false });
  t.ok("expired AFTER signing: rejected, reported, wallet asked once, nothing retried, no broadcast", r.ok === false && r.failure.kind === "blockhash-expired-after-signing" && r.blockhashStillValidAfterSigning === false && w.calls.length === 1 && sendLike(touched).length === 0); }

process.exit(t.done("signOnlyPool (MOCKED)") ? 1 : 0);
