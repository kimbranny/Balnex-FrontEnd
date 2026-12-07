// MOCKED (fake transaction objects and connection; no RPC, no wallet, no Phantom). Logic of the BALNEX-owned compute budget:
// simulation-derived limit with margin, instruction encoding, fee from the message, cost breakdown without double counting,
// and the strict reviewed-vs-signed integrity check. The pinned-SDK / real web3.js proof is computeBudgetReal.test.mjs (CI).
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const CB_SRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const C = await loadSrc("lib/computeBudget.js");
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};\n${CB_SRC}`;
const R = await loadSrc("lib/txRunner.js", prelude);
const t = makeRunner();
const CBID = "ComputeBudget111111111111111111111111111111";
const le32 = (n) => [2, n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const le64 = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return [...b]; };

// ---- limit from simulation ----
t.ok("limit = ceil(consumed x 1.25) + budget-instruction cost", C.limitFromSimulation(200000) === 250000 + C.BUDGET_INSTRUCTION_UNITS);
t.ok("rounds up", C.limitFromSimulation(100001) === Math.ceil(100001 * 1.25) + C.BUDGET_INSTRUCTION_UNITS);
t.ok("floor applies to tiny simulations", C.limitFromSimulation(1000) === C.MIN_COMPUTE_UNITS);
t.ok("ceiling applies near Solana's maximum", C.limitFromSimulation(1_350_000) === C.MAX_COMPUTE_UNITS);
t.ok("more than the maximum is refused", (() => { try { C.limitFromSimulation(1_400_001); return false; } catch { return true; } })());
t.ok("a missing/zero/NaN simulation figure is refused, never guessed", [undefined, null, 0, NaN, -5].every((v) => { try { C.limitFromSimulation(v); return false; } catch { return true; } }));
t.ok("margin is 25%", C.MARGIN_PERCENT === 25);

// ---- instruction encoding (ComputeBudget program layouts) ----
{ const s = C.budgetInstructionSpecs({ units: 250600, microLamports: 0 });
  t.ok("price 0 adds NO price instruction, only the limit (same as the pinned SDK)", s.length === 1 && s[0].kind === "limit" && s[0].programId === CBID && [...s[0].data].join() === le32(250600).join()); }
{ const s = C.budgetInstructionSpecs({ units: 250600, microLamports: 1500 });
  t.ok("price > 0: price first, then limit (SDK order); little-endian data", s.length === 2 && s[0].kind === "price" && [...s[0].data].join() === le64(1500).join() && s[1].kind === "limit"); }
t.ok("invalid limit / price rejected", [{ units: 0 }, { units: 1.5 }, { units: 2_000_000 }, { units: 10, microLamports: -1 }, { units: 10, microLamports: 1.2 }].every((o) => { try { C.budgetInstructionSpecs(o); return false; } catch { return true; } }));
t.ok("BALNEX default priority is 0", C.PRIORITY_MICROLAMPORTS === 0);

// ---- fee from the message ----
const msg = (list, sigs = 1) => ({ header: { numRequiredSignatures: sigs }, staticAccountKeys: ["PAYER", "PROG", CBID].map((k) => ({ toBase58: () => k })), compiledInstructions: list.map(([p, d]) => ({ programIdIndex: p, accountKeyIndexes: [], data: Uint8Array.from(d) })) });
{ const f = C.feeFromMessage(msg([[2, le32(250600)], [1, [9]]]));
  t.ok("limit only: base 5,000, priority 0, total 5,000", f.baseFee === 5000 && f.priorityFee === 0 && f.total === 5000 && f.limit === 250600); }
{ const f = C.feeFromMessage(msg([[2, le64(100000)], [2, le32(800000)], [1, [9]]]));
  t.ok("Phantom's observed values (100,000 microLamports x 800,000 units) = 80,000 priority, 85,000 total", f.priorityFee === 80000 && f.total === 85000); }
{ const f = C.feeFromMessage(msg([[2, le64(1)], [2, le32(1)], [1, [9]]]));
  t.ok("priority fee rounds UP to a whole lamport", f.priorityFee === 1); }
{ const f = C.feeFromMessage(msg([[1, [9]], [1, [9]]], 2));
  t.ok("two signatures cost 10,000; no limit instruction assumes 200,000 per instruction", f.baseFee === 10000 && f.effectiveLimit === 400000 && f.limit === null); }

// ---- cost breakdown: each cost once ----
{ const c = C.costBreakdown({ deposit: 100000000, poolFee: 15000000, outflow: 100000000 + 15000000 + 17000000 + 5000, baseFee: 5000, priorityFee: 0, networkFee: 5000, balance: 1e9 });
  t.ok("rent is what remains after deposit, pool fee and network fee (fee not counted twice)", c.rent === 17000000 && c.total === 100000000 + 15000000 + 17000000 + 5000);
  t.ok("total equals the simulated outflow", c.total === c.simulatedOutflow && c.baseFee === 5000 && c.priorityFee === 0); }
{ const c = C.costBreakdown({ deposit: 1, poolFee: 2, outflow: 3, baseFee: 5000, priorityFee: 0, networkFee: 5000, balance: 0 });
  t.ok("rent never goes negative", c.rent === 0); }
{ const c = C.costBreakdown({ deposit: 10, poolFee: 20, outflow: null, networkFee: 5000, balance: 0 });
  t.ok("no simulation figure: rent 0, fee still included, base/priority unknown", c.rent === 0 && c.total === 10 + 20 + 5000 && c.baseFee === null); }

// ---- strict integrity through signSendConfirm ----
const key = (n) => ({ toBase58: () => n });
const KEYS = ["PAYER", "A", "PROG1", CBID];
const REVIEWED = [{ p: 3, d: le32(250600) }, { p: 2, d: [1, 2, 3] }];
const fakeTx = (o = {}) => {
  const keys = (o.keys || KEYS).map(key);
  const list = o.ixs || REVIEWED;
  const compiled = list.map((x) => ({ programIdIndex: x.p, accountKeyIndexes: [0, 1], data: Uint8Array.from(x.d) }));
  const tx = { feePayer: keys[0], recentBlockhash: o.bh || "BH1", signatures: [{ publicKey: keys[0], signature: o.signed ? Buffer.alloc(64, 1) : null }],
    serializeMessage: () => Buffer.from("M:" + JSON.stringify(list) + keys.map((k) => k.toBase58()).join() + tx.recentBlockhash), verifySignatures: () => true, serialize: () => Buffer.alloc(300),
    compileMessage: () => ({ staticAccountKeys: keys, compiledInstructions: compiled, header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 }, recentBlockhash: tx.recentBlockhash, addressTableLookups: [] }) };
  return tx;
};
const conn = (sent) => ({ rpcEndpoint: "https://api.devnet.solana.com", isBlockhashValid: async () => ({ value: true }), getBlockHeight: async () => 100,
  sendRawTransaction: async (b) => { sent.push(1); return "SIG"; }, getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) });
const wallet = (mutate) => async (x) => { const out = mutate ? mutate(x) : x; out.signatures = [{ publicKey: key("PAYER"), signature: Buffer.alloc(64, 1) }]; return Object.assign(out, { serialize: () => Buffer.from("W") }); };
const base = { enforceIntegrity: true, expectedBudget: { units: 250600, microLamports: 0 }, reviewedFeeLamports: 5000 };
const run = async (txObj, signTransaction, extra = {}) => { const sent = []; let e = null, r = null; try { r = await R.signSendConfirm({ connection: conn(sent), transaction: txObj, signTransaction, ...base, ...extra }); } catch (x) { e = x; } return { sent, e, r }; };

{ const { sent, r, e } = await run(fakeTx(), wallet());
  t.ok("untouched message passes the strict check and is submitted", !e && r.signature === "SIG" && sent.length === 1 && r.timeline.integrityCheck.passed === true && r.timeline.reviewedFee.total === 5000); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ ixs: [{ p: 3, d: le64(100000) }, { p: 3, d: le32(800000) }, ...REVIEWED.slice(1)] })));
  t.ok("a wallet that swaps in its own compute budget is rejected, nothing submitted", e?.details?.integrityViolation === true && e.details.submitted === false && sent.length === 0 && /ADDED|REMOVED/.test(e.details.integrityNotes.join())); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ ixs: [REVIEWED[0], { p: 2, d: [1, 2, 4] }] })));
  t.ok("changed instruction data is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ keys: ["OTHER", "A", "PROG1", CBID] })));
  t.ok("a changed fee payer is rejected", e?.details?.integrityViolation === true && /FEE PAYER CHANGED/.test(e.details.integrityNotes.join()) && sent.length === 0); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ keys: ["PAYER", "DEST", "PROG1", CBID] })));
  t.ok("a changed account (destination) is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ ixs: [REVIEWED[1], REVIEWED[0]] })));
  t.ok("re-ordered instructions are rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await run(fakeTx(), wallet(() => fakeTx({ bh: "BH2" })));
  t.ok("a changed blockhash is rejected", e?.details?.integrityViolation === true && sent.length === 0); }
{ const { sent, e } = await run(fakeTx(), wallet(), { reviewedFeeLamports: 4000 });
  t.ok("fee in the transaction differs from the reviewed fee: rejected BEFORE the wallet opens", e?.details?.integrityViolation === true && e.details.submitted === false && sent.length === 0); }
{ let asked = false; const { e } = await run(fakeTx({ ixs: [{ p: 3, d: le32(999999) }, REVIEWED[1]] }), async (x) => { asked = true; return x; });
  t.ok("a compute budget that differs from the reviewed one is rejected before the wallet opens", e?.details?.integrityViolation === true && asked === false); }
{ let asked = false; const { e } = await run(fakeTx(), async (x) => { asked = true; return x; }, { method: "signAndSend", sendTransaction: async () => "SIG" });
  t.ok("strict mode refuses the sign-and-send route (cannot be verified)", e?.details?.integrityViolation === true && asked === false); }
{ // non-strict callers (Add/Remove liquidity, Mainnet) are unchanged: a changed message is still only flagged
  const sent = []; const w = console.warn; console.warn = () => {};
  const r = await R.signSendConfirm({ connection: conn(sent), transaction: fakeTx(), signTransaction: wallet(() => fakeTx({ bh: "BH2" })) });
  console.warn = w;
  t.ok("without enforceIntegrity behaviour is exactly as before (flag only, not blocked)", r.signature === "SIG" && sent.length === 1 && r.timeline.signedMessageDiff.unexpected === true && !r.timeline.integrityEnforced); }

// ---- guards ----
{ const lib = fs.readFileSync("src/lib/txRunner.js", "utf8").replace(/\/\/.*$/gm, "");
  t.ok("still exactly one wallet request", (lib.match(/await signTransaction\(/g) || []).length === 1); }
{ const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  t.ok("budget is applied only for legacy Devnet", /if \(legacy && CLUSTER === "devnet"\) \{\s*let units;/.test(page));
  t.ok("strict check is enabled only when BALNEX applied a budget", /enforceIntegrity: !!active\.budget/.test(page)); }
{ const src = fs.readFileSync("src/lib/computeBudget.js", "utf8"); t.ok("computeBudget.js has no imports (pure)", !/^import /m.test(src)); }
process.exit(t.done("computeBudget (MOCKED)") ? 1 : 0);
