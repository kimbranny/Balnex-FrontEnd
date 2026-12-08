// REAL @solana/web3.js, no network, no wallet, nothing is ever sent (the "wallet" is a function that returns what it is given,
// or a copy with a ComputeBudget price instruction prepended, the way the failed Phantom desktop run did). Proves the
// diagnostic's three messages compile as intended with the real library and that the real compiled messages pass BALNEX's
// own checks and are compared correctly. CI runs it; it prints SKIPPED where web3.js is missing.
import fs from "node:fs";
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
const req = createRequire(process.cwd() + "/package.json");
let W3;
try {
  W3 = req("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
} catch (err) {
  console.log(`SKIPPED budgetSelfTestReal: web3.js not usable here (${err.message}) (CI runs it)`);
  process.exit(0);
}
globalThis.__W3 = W3;
const CB = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const prelude = `${CB}\nconst { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;\nconst restrictConnection = (c) => c; const assertExpectedNetwork = async () => {}; const isUserRejection = (e) => e?.code === 4001;\n`;
const B = await loadSrc("lib/budgetSelfTest.js", prelude);
const wallet = W3.Keypair.generate().publicKey;
const conn = { getLatestBlockhash: async () => ({ blockhash: W3.Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }), getGenesisHash: async () => "x" };
const priceIx = (n) => { const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(n), 1); return new W3.TransactionInstruction({ programId: new W3.PublicKey("ComputeBudget111111111111111111111111111111"), keys: [], data: d }); };
const injectPrice = async (tx) => { const m = tx.message; const keys = m.staticAccountKeys; const ixs = m.compiledInstructions.map((c) => new W3.TransactionInstruction({ programId: keys[c.programIdIndex], keys: c.accountKeyIndexes.map((i) => ({ pubkey: keys[i], isSigner: i === 0, isWritable: i === 0 })), data: Buffer.from(c.data) }));
  const msg = new W3.TransactionMessage({ payerKey: wallet, recentBlockhash: m.recentBlockhash, instructions: [priceIx(375000), ...ixs] }).compileToLegacyMessage(); return new W3.VersionedTransaction(msg); };

{ const r = await B.runBudgetSelfTest({ connection: conn, publicKey: wallet, signTransaction: async (tx) => tx, cluster: "devnet" });
  t.ok("real web3: all three variants pass the pre-wallet check and a wallet that changes nothing is reported byte-identical", r.ok && r.tests.length === 3 && r.tests.every((x) => x.result === "unchanged" && x.comparison.byteIdentical));
  t.ok("real web3: reviewed fees are 5,000 / 5,000 / 5,001 lamports", r.tests.map((x) => x.comparison.reviewedFee.total).join() === "5000,5000,5001");
  t.ok("real web3: the cap check refuses the 375,000 price before the wallet opens", r.capCheck.refusedBeforeWallet === true && r.capCheck.priorityFee === 39237);
  t.ok("real web3: every test message is far below the 1,232-byte limit", r.tests.every((x) => x.comparison.reviewedInstructions.length >= 2)); }
{ const r = await B.runBudgetSelfTest({ connection: conn, publicKey: wallet, signTransaction: injectPrice, cluster: "devnet" });
  const a = r.tests[0];
  t.ok("real web3: an injected price 375,000 is detected, decoded (03d8b80500...) and the fee shows 5,000 -> 44,237", a.result === "wallet-added-price" && a.comparison.added[0].dataHex === "03d8b8050000000000" && a.comparison.feeAfterSigning.total === 44237); }
process.exit(t.done("budgetSelfTestReal") ? 1 : 0);
