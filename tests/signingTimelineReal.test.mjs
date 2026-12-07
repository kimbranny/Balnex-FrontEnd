// REAL @solana/web3.js, NO network, NO real wallet. The message summary and the reviewed-vs-signed comparison on real legacy
// and v0 transactions, including wallets that (in local simulations) add, reorder or round-trip instructions. Proves the
// diagnostics and that the flow is never blocked or rewritten; says nothing about the real Phantom app. CI runs it.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
let W3;
try { W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js"); if (!W3.TransactionMessage) throw new Error("incomplete"); }
catch { console.log("SKIPPED signingTimelineReal: @solana/web3.js is not fully installed here (CI runs it)"); process.exit(0); }
globalThis.__W3 = W3;
const R = await loadSrc("lib/txRunner.js", "const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;");
const { Keypair, Transaction, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } = W3;
const kp = Keypair.generate(), a = Keypair.generate().publicKey, b = Keypair.generate().publicKey;
const bh = () => Keypair.generate().publicKey.toBase58();
const BH = bh();
const ixs = () => [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: a, lamports: 1000 }), SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: b, lamports: 2000 })];
const mk = (list = ixs()) => new Transaction({ feePayer: kp.publicKey, recentBlockhash: BH }).add(...list);
const NS = { requireAllSignatures: false, verifySignatures: false };
const sign = (tx) => { tx.partialSign(kp); return tx; };

// summary of a real legacy transaction
{ const tx = mk(); tx.serialize(NS);
  const s = R.summariseMessage(tx);
  t.ok("legacy summary: blockhash, fee payer, header, 2 instructions to the System program", s.blockhash === BH && s.feePayer === kp.publicKey.toBase58() && s.header.numRequiredSignatures === 1 && s.instructions.length === 2 && s.instructions[0].programId === SystemProgram.programId.toBase58());
  t.ok("legacy summary: instruction accounts are public keys, data length 12 (System transfer)", s.instructions[0].accounts[0] === kp.publicKey.toBase58() && s.instructions[0].accounts[1] === a.toBase58() && s.instructions[0].dataBytes === 12);
  t.ok("legacy summary: size equals the unsigned serialization", s.sizeBytes === tx.serialize(NS).length); }
// summary of a v0 transaction matches the legacy one for the same operation
{ const v0 = new VersionedTransaction(new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: BH, instructions: ixs() }).compileToV0Message());
  const s = R.summariseMessage(v0), l = R.summariseMessage(mk());
  t.ok("v0 summary yields the same instruction fingerprints as legacy", s.instructions.map((x) => x.dataHash).join() === l.instructions.map((x) => x.dataHash).join() && s.instructions[1].accounts.join() === l.instructions[1].accounts.join() && s.lookupTables === 0); }

// identical across the wire round trip (what a well-behaved wallet returns)
{ const before = mk(); before.serialize(NS);
  const signed = Transaction.from(sign(Transaction.from(before.serialize(NS))).serialize());
  const d = R.diffMessages(R.summariseMessage(before), R.summariseMessage(signed));
  t.ok("a well-behaved wallet's returned transaction compares IDENTICAL", d.comparable && d.messageIdentical === true && d.unexpected === false); }

// end-to-end through signSendConfirm with simulated wallets
const conn = (cap) => ({ rpcEndpoint: "https://api.devnet.solana.com", isBlockhashValid: async () => ({ value: true }), getBlockHeight: async () => 500,
  sendRawTransaction: async (bytes) => { cap.bytes = Buffer.from(bytes); throw new Error("captured, not sent"); }, getSignatureStatuses: async () => ({ value: [null] }) });
const run = async (wallet) => { const tx = mk(); tx.serialize(NS); const cap = {}; let e;
  const warns = []; const w = console.warn; console.warn = (...x) => warns.push(x);
  try { await R.signSendConfirm({ connection: conn(cap), transaction: tx, signTransaction: (x) => wallet(x) }); } catch (x) { e = x; }
  console.warn = w; return { cap, e, tl: e.details.timeline, warns }; };

{ const { tl, warns } = await run(async (x) => Transaction.from(sign(Transaction.from(x.serialize(NS))).serialize()));
  t.ok("round-trip wallet: no change reported, no warning", tl.signedMessageDiff.messageIdentical === true && warns.length === 0 && tl.messageUnchangedBySigning === true);
  t.ok("real timings and derived numbers are present", typeof tl.msFromSignRequestToSigned === "number" && tl.derived.blocksPerSecond && tl.reviewedMessage.sizeBytes === tl.signedMessage.sizeBytes); }

// wallet PREPENDS a compute-budget instruction (a typical wallet-side addition)
{ const { cap, tl, warns } = await run(async (x) => sign(mk([ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), ...x.instructions])));
  const d = tl.signedMessageDiff;
  t.ok("wallet-added compute-budget instruction is detected and named", d.unexpected === true && d.changes.instructionsAdded.length === 1 && d.changes.instructionsAdded[0].programId === ComputeBudgetProgram.programId.toBase58());
  t.ok("…with the instruction count, size and account additions reported", d.changes.instructionCount.after === 3 && d.changes.sizeBytes.after > d.changes.sizeBytes.before && d.changes.accountKeysAdded.includes(ComputeBudgetProgram.programId.toBase58()));
  t.ok("…the original instructions are NOT reported as changed", d.changes.instructionsRemoved.length === 0 && d.changes.feePayer === null && d.changes.blockhash === null);
  t.ok("…flagged with a console warning, yet the wallet's signed bytes are what is submitted (flow unchanged)", warns.length === 1 && cap.bytes && Transaction.from(cap.bytes).instructions.length === 3 && Transaction.from(cap.bytes).verifySignatures(true)); }

// wallet re-orders the instructions
{ const { tl } = await run(async (x) => sign(mk([...x.instructions].reverse())));
  t.ok("re-ordered instructions are detected as an order change only", tl.signedMessageDiff.changes.instructionOrderChanged === true && tl.signedMessageDiff.changes.instructionsAdded.length === 0 && tl.signedMessageDiff.changes.instructionsRemoved.length === 0); }

// wallet swaps a destination (a malicious-looking change must be loud)
{ const evil = Keypair.generate().publicKey;
  const { tl } = await run(async (x) => sign(mk([SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: evil, lamports: 1000 }), x.instructions[1]])));
  const d = tl.signedMessageDiff;
  t.ok("a changed destination account shows as one removed and one added instruction, with the new account listed", d.unexpected && d.changes.instructionsAdded.length === 1 && d.changes.instructionsRemoved.length === 1 && d.changes.accountKeysAdded.includes(evil.toBase58()) && d.changes.accountKeysRemoved.includes(a.toBase58())); }

// the report stays JSON-safe and free of secrets
{ const { e } = await run(async (x) => sign(mk([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ...x.instructions])));
  const json = JSON.stringify(R.describeError(e));
  t.ok("report is JSON-safe and contains no key material", json.length > 500 && !json.includes(Buffer.from(kp.secretKey).toString("base64"))); }
process.exit(t.done("signingTimelineReal (real web3.js, no network)") ? 1 : 0);
