// REAL LIBRARIES, NO network, NO wallet, NO transaction is ever submitted (sendRawTransaction is a recorder).
// Uses the exact pinned Raydium SDK (0.2.87-alpha) and real @solana/web3.js to prove that BALNEX's own compute-budget
// instructions are byte-identical to what the SDK's `computeBudgetConfig` produces, that the fee computed from the final
// message is right, that the final transaction stays under 1,232 bytes, and that a wallet which alters the reviewed
// transaction (Phantom-style compute-budget insertion, other fee payer, other destination) is rejected before submission.
// It says nothing about the real Phantom app (that needs a device). CI runs it; it prints SKIPPED where deps are missing.
import fs from "node:fs";
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
const req = createRequire(process.cwd() + "/package.json");
let W3, SDK;
try {
  W3 = req("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
  SDK = req("@raydium-io/raydium-sdk-v2"); // the package has no "exports" map: Node loads its CommonJS build (main)
  if (typeof SDK.addComputeBudget !== "function") throw new Error("addComputeBudget not exported");
} catch (err) {
  console.log(`SKIPPED computeBudgetReal: web3.js / pinned Raydium SDK not usable here (${err.message}) (CI runs it)`);
  process.exit(0);
}
globalThis.__W3 = W3;
const { Keypair, Transaction, SystemProgram, ComputeBudgetProgram, TransactionInstruction, PublicKey } = W3;
const CB_SRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const C = await loadSrc("lib/computeBudget.js");
const RAY = await loadSrc("lib/raydium.js", `class StageError extends Error{constructor(s,m,d){super(m);this.stage=s;this.details=d}};const { PublicKey, TransactionInstruction } = globalThis.__W3;\n${CB_SRC}\n${fs.readFileSync("src/lib/solAmount.js", "utf8").replace(/^export /gm, "")}`);
const R = await loadSrc("lib/txRunner.js", `const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;\n${CB_SRC}`);

// 1. the pin
const pinned = JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies["@raydium-io/raydium-sdk-v2"];
const installed = JSON.parse(fs.readFileSync("node_modules/@raydium-io/raydium-sdk-v2/package.json", "utf8")).version;
t.ok("the installed SDK is exactly the pinned 0.2.87-alpha", pinned === "0.2.87-alpha" && installed === "0.2.87-alpha", `${pinned} / ${installed}`);

// 2. SDK computeBudgetConfig output vs BALNEX's instructions
const same = (a, b) => a.programId.equals(b.programId) && a.keys.length === 0 && b.keys.length === 0 && Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) === 0;
for (const [units, micro] of [[250600, 0], [250600, 1500], [1400000, 100000]]) {
  const sdkIx = SDK.addComputeBudget({ units, microLamports: micro }).instructions;
  const mine = C.budgetInstructionSpecs({ units, microLamports: micro, explicitPrice: micro > 0 }).map((s) => new TransactionInstruction({ programId: new PublicKey(s.programId), keys: [], data: Buffer.from(s.data) }));
  t.ok(`SDK computeBudgetConfig {units:${units}, microLamports:${micro}} == BALNEX instructions (count, order, program, data bytes)`, sdkIx.length === mine.length && sdkIx.every((x, i) => same(x, mine[i])));
}
t.ok("SDK: microLamports 0 yields only the limit instruction (no price instruction)", SDK.addComputeBudget({ units: 1000, microLamports: 0 }).instructions.length === 1);
t.ok("web3.js ComputeBudgetProgram.setComputeUnitLimit / setComputeUnitPrice produce the same bytes", same(ComputeBudgetProgram.setComputeUnitLimit({ units: 250600 }), new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from(C.budgetInstructionSpecs({ units: 250600, microLamports: 0, explicitPrice: false })[0].data) })) && same(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1500 }), new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from(C.budgetInstructionSpecs({ units: 1, microLamports: 1500 })[0].data) })));

// 3. a pool-shaped legacy transaction (same account/size profile as the real 909-byte Create Pool transaction)
const kp = Keypair.generate();
const pk = () => Keypair.generate().publicKey;
const m = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const CPMM = new PublicKey("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
const wsolAcct = pk();
const poolKeys = Array.from({ length: 17 }, pk);
const poolIxs = () => [
  new TransactionInstruction({ programId: SystemProgram.programId, keys: [m(kp.publicKey, true, true), m(wsolAcct, false, true)], data: Buffer.alloc(52, 3) }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(wsolAcct, false, true), m(kp.publicKey, true, true)], data: Buffer.from([1]) }),
  new TransactionInstruction({ programId: CPMM, keys: [m(kp.publicKey, true, true), ...poolKeys.map((k) => m(k, false, true))], data: Buffer.alloc(32, 7) }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(wsolAcct, false, true), m(kp.publicKey, true, true), m(kp.publicKey, true, true)], data: Buffer.from([9]) }),
];
const BH = pk().toBase58();
const mk = (list) => new Transaction({ feePayer: kp.publicKey, recentBlockhash: BH }).add(...list);
const NS = { requireAllSignatures: false, verifySignatures: false };

const before = mk(poolIxs());
const sizeBefore = before.serialize(NS).length;
const tx = mk(poolIxs());
const added = RAY.applyComputeBudget(tx, { units: 250600, microLamports: 0 });
t.ok("applyComputeBudget prepends exactly [SetComputeUnitPrice(0), SetComputeUnitLimit], in that order", added === 2 && tx.instructions.length === 6 && tx.instructions[0].programId.equals(ComputeBudgetProgram.programId) && tx.instructions[1].programId.equals(ComputeBudgetProgram.programId) && same(tx.instructions[0], ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 })) && same(tx.instructions[1], ComputeBudgetProgram.setComputeUnitLimit({ units: 250600 })));
t.ok("the four original instructions follow, unchanged and in order", poolIxs().every((x, i) => x.programId.equals(tx.instructions[i + 2].programId) && Buffer.compare(x.data, tx.instructions[i + 2].data) === 0 && x.keys.length === tx.instructions[i + 2].keys.length));
{ const sdkTx = mk(poolIxs()); sdkTx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 }), ...SDK.addComputeBudget({ units: 250600, microLamports: 0 }).instructions);
  t.ok("the transaction equals the SDK's limit with an explicit web3.js SetComputeUnitPrice(0) in front (message bytes identical)", Buffer.compare(sdkTx.serializeMessage(), tx.serializeMessage()) === 0); }
{ const tx2 = mk(poolIxs()); RAY.applyComputeBudget(tx2, { units: 250600, microLamports: 1500 });
  const sdkTx = mk(poolIxs()); sdkTx.instructions.unshift(...SDK.addComputeBudget({ units: 250600, microLamports: 1500 }).instructions);
  t.ok("with a price too: identical to the SDK's output", Buffer.compare(sdkTx.serializeMessage(), tx2.serializeMessage()) === 0); }
t.ok("applying twice is refused", (() => { try { RAY.applyComputeBudget(tx, { units: 250600, microLamports: 0 }); return false; } catch { return true; } })());
t.ok("a signed transaction is never modified", (() => { const s = mk(poolIxs()); s.partialSign(kp); try { RAY.applyComputeBudget(s, { units: 250600, microLamports: 0 }); return false; } catch { return true; } })());

// 4. size and fee from the final message
const sizeAfter = tx.serialize(NS).length;
t.ok(`size grows only by the ComputeBudget program key (32) + the price instruction (12) + the limit instruction (8) (${sizeBefore} -> ${sizeAfter}) and stays below 1,232 bytes`, sizeAfter - sizeBefore === 32 + (1 + 1 + 1 + 9) + (1 + 1 + 1 + 5) && sizeAfter < 1232);
{ const signedTx = mk(poolIxs()); RAY.applyComputeBudget(signedTx, { units: 250600, microLamports: 1500 }); signedTx.partialSign(kp);
  t.ok("signed, with price and limit, strict serialization is still below 1,232 bytes", signedTx.serialize().length < 1232); }
{ const f = R.describeFee(tx);
  t.ok("fee from the final message: base 5,000 (1 signature), priority 0, total 5,000, limit 250,600", f.baseFee === 5000 && f.priorityFee === 0 && f.total === 5000 && f.limit === 250600 && f.microLamports === 0 && f.signatures === 1); }
{ const tx3 = mk(poolIxs()); RAY.applyComputeBudget(tx3, { units: 800000, microLamports: 100000 });
  const f = R.describeFee(tx3);
  t.ok("Phantom's observed budget (800,000 x 100,000) priced from a real message = 80,000 priority / 85,000 total", f.priorityFee === 80000 && f.total === 85000); }
{ const tx4 = mk(poolIxs()); RAY.applyComputeBudget(tx4, { units: 123457, microLamports: 3 });
  t.ok("priority fee = ceil(price x limit / 1e6) on a real message", R.describeFee(tx4).priorityFee === Math.ceil((3 * 123457) / 1e6)); }

// 5. strict integrity with real transactions; the connection only records, nothing is ever submitted
const conn = (sent) => ({ rpcEndpoint: "https://api.devnet.solana.com", isBlockhashValid: async () => ({ value: true }), getBlockHeight: async () => 100,
  sendRawTransaction: async (b) => { sent.push(b.length); return "SIG"; }, getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) });
const opts = { enforceIntegrity: true, expectedBudget: { units: 250600, microLamports: 0 }, reviewedFeeLamports: 5000 };
const attempt = async (wallet) => { const sent = []; const reviewed = mk(poolIxs()); RAY.applyComputeBudget(reviewed, { units: 250600, microLamports: 0 }); let e = null, r = null;
  const w = console.warn; console.warn = () => {};
  try { r = await R.signSendConfirm({ connection: conn(sent), transaction: reviewed, signTransaction: wallet, ...opts }); } catch (x) { e = x; }
  console.warn = w; return { sent, e, r }; };
const honest = async (x) => { x.partialSign(kp); return x; };
{ const { sent, r, e } = await attempt(honest);
  t.ok("an honest wallet (signs the same transaction): accepted, fee verified, one (recorded) submission", !e && r.signature === "SIG" && sent.length === 1 && r.timeline.integrityCheck.passed && r.timeline.integrityCheck.feeAfterSigning === 5000, e?.message); }
{ const { sent, r, e } = await attempt(async (x) => { const y = Transaction.from(x.serialize(NS)); y.partialSign(kp); return y; });
  t.ok("a wallet that round-trips the transaction through bytes (new object, same message): accepted", !e && r?.signature === "SIG" && sent.length === 1, e?.message); }
// Phantom-style: the wallet prepends its own price+limit to a transaction that already had a budget
{ const { sent, e } = await attempt(async (x) => { const y = mk([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100000 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 800000 }), ...x.instructions]); y.partialSign(kp); return y; });
  t.ok("a wallet that adds its own compute-budget instructions on top is REJECTED, nothing submitted", e?.details?.integrityViolation === true && e.details.submitted === false && sent.length === 0 && /ADDED/.test(e.details.integrityNotes.join()), e?.message); }
{ const { sent, e } = await attempt(async (x) => { const list = x.instructions.map((i, n) => (n === 0 ? ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }) : i)); const y = mk(list); y.partialSign(kp); return y; });
  t.ok("a wallet that raises the compute-unit limit is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const other = Keypair.generate();
  const { sent, e } = await attempt(async () => { const y = new Transaction({ feePayer: other.publicKey, recentBlockhash: BH }).add(...mk(poolIxs()).instructions); y.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 250600 })); y.partialSign(other); return y; });
  t.ok("a different fee payer is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const evil = pk();
  const { sent, e } = await attempt(async (x) => { const list = x.instructions.map((i, n) => (n === 3 ? new TransactionInstruction({ programId: i.programId, data: i.data, keys: [{ ...i.keys[0], pubkey: evil }, ...i.keys.slice(1)] }) : i)); const y = mk(list); y.partialSign(kp); return y; });
  t.ok("a changed destination account is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await attempt(async (x) => { const y = mk(x.instructions.slice().reverse()); y.partialSign(kp); return y; });
  t.ok("re-ordered instructions are rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await attempt(async (x) => { const y = mk(x.instructions.map((i, n) => (n === 3 ? new TransactionInstruction({ programId: i.programId, keys: i.keys, data: Buffer.from([9, 1]) }) : i))); y.partialSign(kp); return y; });
  t.ok("changed instruction data is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const sent = []; const reviewed = mk(poolIxs()); RAY.applyComputeBudget(reviewed, { units: 250600, microLamports: 0 }); let e = null, asked = false;
  try { await R.signSendConfirm({ connection: conn(sent), transaction: reviewed, signTransaction: async (x) => { asked = true; return x; }, ...opts, reviewedFeeLamports: 85000 }); } catch (x) { e = x; }
  t.ok("a reviewed fee that doesn't match the final message (e.g. 85,000 vs 5,000) stops BEFORE the wallet opens", e?.details?.integrityViolation === true && asked === false && sent.length === 0); }
process.exit(t.done("computeBudgetReal (real web3.js + pinned SDK)") ? 1 : 0);
