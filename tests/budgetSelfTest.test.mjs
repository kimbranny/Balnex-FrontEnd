// Phantom priority-fee diagnostic, MOCKED: fake web3 classes and a fake wallet (no Phantom, no RPC, no chain). Proves the
// logic: three variants, exact pre-wallet message check, byte comparison, decoding of added instructions, the fee maths,
// the 10,000-lamport cap gate before the wallet opens, Devnet-only, and that nothing can be sent. It says nothing about
// what the real Phantom does; that is what running the diagnostic on a device is for.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
const CB = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const src = fs.readFileSync("src/lib/budgetSelfTest.js", "utf8");
const CBID = "ComputeBudget111111111111111111111111111111";
const SYS = "11111111111111111111111111111111";
const WALLET = "4MtAHBwKBLhDkdT3TLRf6Sha4jzP2tuK3QZGs3jQtv9Q";

// Fake web3: a legacy message that serialises its content deterministically and exposes the fields the real one has.
const prelude = `${CB}
class PublicKey { constructor(s){ this.s = s; } toBase58(){ return this.s; } }
const SystemProgram = { transfer: ({ fromPubkey, toPubkey, lamports }) => ({ programId: new PublicKey("${SYS}"), keys: [{ pubkey: fromPubkey }, { pubkey: toPubkey }], data: Uint8Array.from([2,0,0,0,Number(lamports),0,0,0,0,0,0,0]) }) };
class TransactionMessage { constructor(o){ this.o = o; }
  compileToLegacyMessage(){ const keys = [this.o.payerKey.toBase58()]; const add = (k) => { const s = k.toBase58(); if (!keys.includes(s)) keys.push(s); return keys.indexOf(s); };
    const compiled = this.o.instructions.map((ix) => ({ programIdIndex: add(ix.programId), accountKeyIndexes: ix.keys.map((k) => add(k.pubkey)), data: Uint8Array.from(ix.data) }));
    const m = { staticAccountKeys: keys.map((s) => new PublicKey(s)), compiledInstructions: compiled, header: { numRequiredSignatures: 1 }, addressTableLookups: [], blockhash: this.o.recentBlockhash };
    m.serialize = () => Uint8Array.from(JSON.stringify({ k: keys, c: compiled.map((c) => [c.programIdIndex, c.accountKeyIndexes, Array.from(c.data)]), b: m.blockhash }).split("").map((ch) => ch.charCodeAt(0) & 255));
    return m; } }
class VersionedTransaction { constructor(message){ this.message = message; this.version = "legacy"; } }
const restrictConnection = (c) => c; const assertExpectedNetwork = async (c) => { if (c.wrongNet) throw new Error("wrong cluster. Nothing was sent."); };
const isUserRejection = (e) => e?.code === 4001;
`;
const B = await loadSrc("lib/budgetSelfTest.js", prelude);
const pk = { toBase58: () => WALLET };
const PK = (s) => ({ toBase58: () => s });
function walletPk() { return Object.assign(new (class { })(), { toBase58: () => WALLET }); }
const calls = [];
const conn = (extra = {}) => ({ getLatestBlockhash: async () => ({ blockhash: "BH1", lastValidBlockHeight: 1 }), getGenesisHash: async () => "x", sendRawTransaction: () => { calls.push("send"); }, ...extra });
// Rebuild a "message" the way a wallet would: same keys/instructions plus extras.
function mutate(msg, mutator) {
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  const compiled = msg.compiledInstructions.map((c) => ({ ...c, data: Uint8Array.from(c.data) }));
  mutator({ keys, compiled });
  const m = { ...msg, staticAccountKeys: keys.map((s) => PK(s)), compiledInstructions: compiled };
  m.serialize = () => Uint8Array.from(JSON.stringify({ k: keys, c: compiled.map((c) => [c.programIdIndex, c.accountKeyIndexes, Array.from(c.data)]), b: msg.blockhash }).split("").map((ch) => ch.charCodeAt(0) & 255));
  return m;
}
const priceData = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return Uint8Array.from(b); };
const wallets = {
  honest: async (tx) => tx,
  injectsPrice375k: async (tx) => ({ message: mutate(tx.message, ({ keys, compiled }) => { compiled.unshift({ programIdIndex: keys.indexOf(CBID), accountKeyIndexes: [], data: priceData(375000) }); }), signatures: [new Uint8Array(64).fill(1)] }),
  injectsOther: async (tx) => ({ message: mutate(tx.message, ({ keys, compiled }) => { keys.push("Evil1111111111111111111111111111111111111"); compiled.push({ programIdIndex: keys.length - 1, accountKeyIndexes: [0], data: Uint8Array.from([9]) }); }), signatures: [] }),
  mutatesInPlace: async (tx) => { const m = mutate(tx.message, ({ keys, compiled }) => { compiled.unshift({ programIdIndex: keys.indexOf(CBID), accountKeyIndexes: [], data: priceData(375000) }); }); tx.message = m; return tx; },
  rejects: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); },
};
// Only variant A (no price instruction) gets a price injected by this fake Phantom; B and C already have one, so it leaves them alone.
const phantomLike = async (tx) => (tx.message.compiledInstructions.some((c) => tx.message.staticAccountKeys[c.programIdIndex].toBase58() === CBID && c.data[0] === 3) ? tx : wallets.injectsPrice375k(tx));
const run = (signTransaction, o = {}) => B.runBudgetSelfTest({ connection: conn(o.conn), publicKey: walletPk(), signTransaction, cluster: o.cluster ?? "devnet" });

// ---- decoding / fee maths ----
t.ok("test limit and cap are the agreed values", B.TEST_LIMIT_UNITS === 104630 && B.TEST_FEE_CAP_LAMPORTS === 10000);
t.ok("375,000 µ-lamports x 104,630 units = 39,237 lamports priority fee, total 44,237 (matches the failed run)", (() => { const f = Math.ceil((375000 * 104630) / 1e6); return f === 39237 && 5000 + f === 44237; })());

// ---- honest wallet: all three byte-identical ----
{ const r = await run(wallets.honest);
  t.ok("the run completes with three variants A, B, C in order", r.ok && r.tests.length === 3 && r.tests.map((x) => x.variant).join() === "limit-only,limit-price-0,limit-price-1");
  t.ok("a wallet that returns the transaction untouched is reported 'unchanged' and byte-identical for all three", r.tests.every((x) => x.result === "unchanged" && x.comparison.byteIdentical));
  const [a, b, c] = r.tests;
  t.ok("A has [limit, transfer]; B has [price 0, limit, transfer]; C has [price 1, limit, transfer]", a.comparison.reviewedInstructions.map((i) => i.kind).join() === "SetComputeUnitLimit,System transfer" && b.comparison.reviewedInstructions.map((i) => i.kind).join() === "SetComputeUnitPrice,SetComputeUnitLimit,System transfer" && b.comparison.reviewedInstructions[0].detail.microLamportsPerUnit === "0" && c.comparison.reviewedInstructions[0].detail.microLamportsPerUnit === "1");
  t.ok("reviewed fees: A 5,000; B 5,000 (price 0); C 5,001 (price 1 x 104,630 = 1 lamport rounded up)", a.comparison.reviewedFee.total === 5000 && b.comparison.reviewedFee.total === 5000 && c.comparison.reviewedFee.priorityFee === 1 && c.comparison.reviewedFee.total === 5001);
  t.ok("the cap check runs without the wallet and refuses a 375,000 price (39,237 > 10,000)", r.capCheck.refusedBeforeWallet === true && r.capCheck.priorityFee === 39237 && r.capCheck.capLamports === 10000);
  t.ok("nothing was sent", calls.length === 0); }

// ---- a Phantom-like wallet (injects a 375,000 price only when none exists) ----
{ const r = await run(phantomLike);
  const [a, b, c] = r.tests;
  t.ok("A: the injected SetComputeUnitPrice is detected and decoded as 375,000", a.result === "wallet-added-price" && a.comparison.added.length === 1 && a.comparison.added[0].kind === "SetComputeUnitPrice" && a.comparison.added[0].detail.microLamportsPerUnit === "375000" && a.comparison.added[0].dataHex === "03d8b8050000000000");
  t.ok("A: fee goes 5,000 -> 44,237, increase 39,237 lamports", a.comparison.reviewedFee.total === 5000 && a.comparison.feeAfterSigning.total === 44237 && a.comparison.feeIncreasedLamports === 39237);
  t.ok("A: the signed message is NOT byte-identical", a.comparison.byteIdentical === false);
  t.ok("B and C (explicit price present): untouched and byte-identical", b.result === "unchanged" && c.result === "unchanged" && b.comparison.byteIdentical && c.comparison.byteIdentical); }

// ---- other mutations, in-place edits, rejection ----
{ const r = await run(wallets.injectsOther);
  t.ok("an unexpected added instruction is reported as a changed message, not accepted", r.tests.every((x) => x.result === "wallet-changed-instructions" && x.comparison.added.length === 1 && !x.comparison.byteIdentical)); }
{ const r = await run(wallets.mutatesInPlace);
  t.ok("a wallet that edits the transaction object IN PLACE is still compared against the frozen reviewed copy", r.tests[0].result === "wallet-added-price" && r.tests[0].comparison.reviewedInstructions.length === 2); }
{ const r = await run(wallets.rejects);
  t.ok("rejecting the prompt is reported as 'rejected' (the test continues to the next variant)", r.ok && r.tests.every((x) => x.result === "rejected")); }

// ---- safety gates ----
{ let asked = 0; const r = await run(async (tx) => { asked += 1; return tx; }, { cluster: "mainnet-beta" });
  t.ok("Mainnet (any non-Devnet cluster) is refused and the wallet is not asked", !r.ok && /Devnet only/.test(r.reason) && asked === 0); }
{ let asked = 0; const r = await run(async (tx) => { asked += 1; return tx; }, { conn: { wrongNet: true } });
  t.ok("a wrong-network RPC stops the test before the wallet is asked", !r.ok && asked === 0); }
{ const r = await B.runBudgetSelfTest({ connection: conn(), publicKey: null, signTransaction: async (x) => x, cluster: "devnet" });
  t.ok("no wallet connected: nothing runs", !r.ok); }
{ let asked = 0;
  const bad = { toBase58: () => WALLET };
  let blocked = false;
  try { B.assertBudgetTestMessage({ version: "legacy", message: { header: { numRequiredSignatures: 2 }, staticAccountKeys: [bad], compiledInstructions: [] } }, bad, B.VARIANTS[0]); } catch (e) { blocked = e.blocked === true; }
  t.ok("the pre-wallet check refuses a message with the wrong shape (more than one signer)", blocked && asked === 0); }
t.ok("the cap gate refuses a priority fee above 10,000 and allows exactly 10,000 or less", (() => {
  const mk = (price) => ({ staticAccountKeys: [PK(WALLET), PK(CBID)], header: { numRequiredSignatures: 1 }, compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [], data: priceData(price) }, { programIdIndex: 1, accountKeyIndexes: [], data: Uint8Array.from([2, 0xb6, 0x98, 0x01, 0x00]) }] });
  try { B.assertWithinFeeCap(mk(375000)); return false; } catch (e) { if (!e.blocked) return false; }
  return B.assertWithinFeeCap(mk(95000)).priorityFee === 9940 && (() => { try { B.assertWithinFeeCap(mk(96000)); return false; } catch (e) { return e.blocked === true; } })(); })());

// ---- the file itself can't send ----
t.ok("the diagnostic source never calls send / simulate / confirm / sign-and-send", !/\b(sendTransaction|sendRawTransaction|signAndSendTransaction|simulateTransaction|confirmTransaction)\b/.test(src.replace(/\/\/.*$/gm, "")));
t.ok("the RPC is restricted to read-only lookups", /restrictConnection\(rawConnection\)/.test(src));
t.ok("it is wired to the Liquidity page diagnostics, Devnet only, and does not touch the Create Pool handlers", /runBudgetSelfTest\(\{ connection, publicKey, signTransaction, cluster: CLUSTER \}\)/.test(fs.readFileSync("src/pages/Liquidity.jsx", "utf8")) && /CLUSTER !== "devnet"/.test(fs.readFileSync("src/pages/Liquidity.jsx", "utf8")));
process.exit(t.done("budgetSelfTest") ? 1 : 0);
