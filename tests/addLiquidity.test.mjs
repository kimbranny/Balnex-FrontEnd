// Add-liquidity tests. EVERYTHING HERE IS MOCKED: fake connections, fake wallet, fake pool state and
// a fake Raydium object that records what it is asked to build. The real shared runner
// (lib/txRunner.js) is exercised, but no RPC, wallet, SDK or chain is involved, so none of this
// proves on-chain behaviour. See the Batch 3 report for what was NOT verified live.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";

const runnerPrelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", runnerPrelude);

// addLiquidity.js imports helpers from tokenCreation.js; the loader strips imports, so that module's
// source is supplied as a prelude (minus its own imports).
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const A = await loadSrc("lib/addLiquidity.js", tokenSrc.replace("${CLUSTER}", "devnet"));
const t = makeRunner();

// ---------- amounts ----------
const ok = (text, d) => A.parseAmount(text, d);
t.ok("parse: simple decimal", ok("1.5", 9).raw === 1500000000n);
t.ok("parse: 6 decimals exact", ok("0.000001", 6).raw === 1n);
t.ok("parse: whole number", ok("42", 0).raw === 42n);
t.ok("parse: no float error (0.1 + 0.2 style)", ok("0.3", 9).raw === 300000000n && ok("123456789.123456789", 9).raw === 123456789123456789n);
t.ok("parse: empty is silent (kind empty, no error text)", ok("", 9).kind === "empty" && ok("  ", 9).error === "");
t.ok("parse: zero rejected", ok("0", 9).kind === "zero" && ok("0.000", 9).kind === "zero");
t.ok("parse: negative rejected", ok("-1", 9).kind === "negative");
t.ok("parse: letters/exponent/two dots rejected", ["abc", "1e5", "1.2.3", "."].every((v) => ok(v, 9).kind === "invalid"));
t.ok("parse: too many decimals rejected with the token's limit", /at most 6/.test(ok("0.0000001", 6).error));
t.ok("rawToText round-trips and trims zeros", A.rawToText(1500000000n, 9) === "1.5" && A.rawToText(5n, 9) === "0.000000005" && A.rawToText(10n ** 9n, 9) === "1");

// ---------- pool sides / selection ----------
const WSOL = "So11111111111111111111111111111111111111112";
const poolInfo = (over = {}) => ({
  id: "POOL1",
  mintA: { address: "TOKMINT111111111111111111111111111111111111", decimals: 6, symbol: "BLX", programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", extensions: {} },
  mintB: { address: WSOL, decimals: 9, symbol: "WSOL", programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", extensions: {} },
  lpMint: { address: "LPMINT", decimals: 6 },
  ...over,
});
{ const s = A.poolSides(poolInfo(), WSOL);
  t.ok("sides: SOL side detected by the WSOL mint, decimals kept", s.B.isSol && !s.A.isSol && s.A.decimals === 6 && s.B.decimals === 9);
  t.ok("sides: labels (token symbol, SOL for wrapped SOL, short mint when no symbol)", A.sideLabel(s.A) === "BLX" && A.sideLabel(s.B) === "SOL" && /…/.test(A.sideLabel({ mint: "ABCDEFGHIJKLMNOP", symbol: "", isSol: false })));
  t.ok("sides: transfer-fee mints are flagged", A.poolSides(poolInfo({ mintA: { ...poolInfo().mintA, extensions: { feeConfig: {} } } }), WSOL).A.hasTransferFee === true); }

// ---------- ratio math ----------
// pool: 1,000,000.000000 BLX (6 dp) vs 50.0 SOL (9 dp); LP supply 1e12 raw
const POOL = { reserveA: 1_000_000_000_000n, reserveB: 50_000_000_000n, lpSupply: 10n ** 12n };
{ const p = A.computePair({ ...POOL, inputRaw: 1_000_000n, baseIn: true }); // 1 BLX
  t.ok("ratio: 1 BLX needs 0.00005 SOL (decimal-correct across 6 and 9 dp)", p.ok && p.otherRaw === 50_000n);
  t.ok("ratio: LP = floor(input * supply / reserve)", p.lpRaw === 1_000_000n); }
{ const p = A.computePair({ ...POOL, inputRaw: 1_000_000_000n, baseIn: false }); // 1 SOL typed
  t.ok("ratio: typing the SOL side gives the token side (20,000 BLX)", p.ok && p.otherRaw === 20_000_000_000n); }
{ const p = A.computePair({ reserveA: 1000n, reserveB: 3n, lpSupply: 1000n, inputRaw: 7n, baseIn: true }); // 7 * 3/1000 = 0.021 -> rounds UP to 1
  t.ok("ratio: the other side rounds UP (the pool never gets less than its share)", p.ok && p.otherRaw === 1n); }
t.ok("ratio: too small to mint any LP is refused", A.computePair({ reserveA: 10n ** 12n, reserveB: 10n ** 12n, lpSupply: 10n, inputRaw: 1n, baseIn: true }).ok === false);
t.ok("ratio: empty pool is refused, not divided by zero", A.computePair({ reserveA: 0n, reserveB: 0n, lpSupply: 0n, inputRaw: 5n, baseIn: true }).ok === false);
t.ok("ratio: zero input refused", A.computePair({ ...POOL, inputRaw: 0n, baseIn: true }).ok === false);
{ const big = 10n ** 18n; const third = big / 3n; const p = A.computePair({ reserveA: big, reserveB: big * 2n, lpSupply: big, inputRaw: third, baseIn: true });
  t.ok("ratio: stays exact beyond 2^53 (BigInt, no Number)", p.ok && p.lpRaw === third && p.otherRaw === third * 2n); }
t.ok("cap: +1% rounds up", A.withCap(100n, 100) === 101n && A.withCap(1n, 100) === 2n && A.withCap(10000n, 50) === 10050n);
t.ok("share after: wallet LP over (supply + added)", Math.abs(A.shareAfter(100n, 100n, 900n) - 20) < 1e-9 && A.shareAfter(0n, 0n, 0n) === 0);

// ---------- validation / balances / fee reserve ----------
const sides = A.poolSides(poolInfo(), WSOL);
const TOK = sides.A.mint;
const bal = (sol, tok) => ({ sol, tokens: { [TOK]: tok } });
const v = (o) => A.validateAdd({ sides, baseIn: true, inputRaw: 1_000_000n, otherRaw: 1_000_000_000n, capInRaw: 1_010_000n, capOtherRaw: 1_010_000_000n, ...o });
t.ok("validate: enough of both passes", v({ balances: bal(2_000_000_000n, 5_000_000n) }).ok);
{ const r = v({ balances: bal(2_000_000_000n, 999_999n) });
  t.ok("validate: insufficient token balance names the token and both amounts", !r.ok && r.problems[0].kind === "insufficient_token" && /BLX/.test(r.problems[0].message) && /0\.999999/.test(r.problems[0].message)); }
{ const r = v({ balances: bal(1_005_000_000n, 5_000_000n) });
  t.ok("validate: SOL deposit alone is not enough — the fee/rent reserve is required", !r.ok && r.problems[0].kind === "insufficient_sol" && /kept for fees/.test(r.problems[0].message)); }
t.ok("validate: SOL exactly at ceiling + reserve passes", v({ balances: bal(1_010_000_000n + A.ADD_RESERVE_LAMPORTS, 5_000_000n) }).ok);
t.ok("validate: one lamport below ceiling + reserve fails", !v({ balances: bal(1_010_000_000n + A.ADD_RESERVE_LAMPORTS - 1n, 5_000_000n) }).ok);
t.ok("validate: SOL on the typed side uses the typed side's ceiling", !A.validateAdd({ sides, baseIn: false, inputRaw: 1_000_000_000n, otherRaw: 1_000_000n, capInRaw: 1_010_000_000n, capOtherRaw: 1_010_000n, balances: bal(1_000_000_000n, 9n) }).ok);
t.ok("validate: both problems reported together", v({ balances: bal(0n, 0n) }).problems.length === 2);
t.ok("validate: unknown token balance counts as zero (balances missing entirely)", !v({ balances: { sol: 5_000_000_000n, tokens: {} } }).ok);
{ const nosol = A.poolSides(poolInfo({ mintB: { ...poolInfo().mintB, address: "OTHERTOKEN", symbol: "OTH" } }), WSOL);
  const r = A.validateAdd({ sides: nosol, baseIn: true, inputRaw: 5n, otherRaw: 5n, capInRaw: 5n, capOtherRaw: 5n, balances: { sol: 1n, tokens: { [nosol.A.mint]: 10n, OTHERTOKEN: 10n } } });
  t.ok("validate: a pool without a SOL side still needs SOL for fees", !r.ok && r.problems[0].kind === "insufficient_fee"); }
{ const max = A.maxInputRaw({ pool: POOL, sides, baseIn: true, balances: bal(10_000_000_000n, 3_000_000_000_000n), bps: 100 });
  const p = A.computePair({ ...POOL, inputRaw: max, baseIn: true });
  t.ok("max: bounded by the SOL balance after reserve and slippage ceiling", max > 0n && A.validateAdd({ sides, baseIn: true, inputRaw: p.inputRaw, otherRaw: p.otherRaw, capInRaw: A.withCap(p.inputRaw, 100), capOtherRaw: A.withCap(p.otherRaw, 100), balances: bal(10_000_000_000n, 3_000_000_000_000n) }).ok); }
t.ok("max: zero when the wallet can't cover the reserve", A.maxInputRaw({ pool: POOL, sides, baseIn: true, balances: bal(1_000n, 10n ** 12n), bps: 100 }) === 0n);

// ---------- deposit instruction decoding (the preview must match the real transaction) ----------
const PROG = "CPMMPROGRAM";
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const depositData = (lp, a, b) => Uint8Array.from([242, 35, 198, 137, 82, 225, 242, 182, ...u64(lp), ...u64(a), ...u64(b)]);
const key = (id) => ({ toBase58: () => id });
const v0 = (data, programId = PROG) => ({ message: { staticAccountKeys: [key("payer"), key(programId)], compiledInstructions: [{ programIdIndex: 0, data: new Uint8Array(4) }, { programIdIndex: 1, data }] } });
const plan = { baseIn: true, inputRaw: 1_000_000n, otherRaw: 50_000n, lpRaw: 7n, capInRaw: 1_010_000n, capOtherRaw: 50_500n };
t.ok("decode: reads lpAmount/maxA/maxB from the deposit instruction", (() => { const d = A.decodeDepositArgs(v0(depositData(7, 1_010_000, 50_500)).message, PROG); return d.lpAmount === 7n && d.maxA === 1_010_000n && d.maxB === 50_500n; })());
t.ok("plan check: matching transaction has no problems", A.checkPlanAgainstTransaction(v0(depositData(7, 1_010_000, 50_500)), PROG, plan).length === 0);
t.ok("plan check: typed side B swaps which max is which", A.checkPlanAgainstTransaction(v0(depositData(7, 50_500, 1_010_000)), PROG, { ...plan, baseIn: false }).length === 0);
t.ok("plan check: wrong LP amount is caught", A.checkPlanAgainstTransaction(v0(depositData(6, 1_010_000, 50_500)), PROG, plan).some((p) => /LP units/.test(p)));
t.ok("plan check: wrong max amounts are caught", A.checkPlanAgainstTransaction(v0(depositData(7, 1_010_001, 50_499)), PROG, plan).length === 2);
t.ok("plan check: no deposit instruction at all is a problem", A.checkPlanAgainstTransaction(v0(new Uint8Array(32)), PROG, plan).some((p) => /expected Raydium deposit/.test(p)));
t.ok("plan check: a deposit-shaped instruction to another program is ignored", A.checkPlanAgainstTransaction(v0(depositData(7, 1_010_000, 50_500), "OtherProgram"), PROG, plan).length === 1);
t.ok("plan check: a legacy transaction can't be checked, so it is refused", A.checkPlanAgainstTransaction({ compileMessage() {} }, PROG, plan).length === 1);

// ---------- recovery storage ----------
const W = new Uint8Array(32).fill(7);
const WALLET = A.base58Encode(W);
const OTHER = A.base58Encode(new Uint8Array(32).fill(9));
const SIGBYTES = new Uint8Array(64).fill(3);
const SIG_B58 = A.base58Encode(SIGBYTES);
const fields = (o = {}) => ({ wallet: WALLET, poolId: "POOL1", lpMint: "LPMINT", plan, labels: { a: "BLX", b: "SOL" }, lpBefore: 100n, slippage: 1, ...o });
const reset = () => storage.clear();

reset();
const OLD_POOLS = JSON.stringify([{ poolId: "POOL1", owner: WALLET, cluster: "devnet", mint: "M", symbol: "BLX", tokenDeposited: "1", solDeposited: "1", createdAt: 1 }]);
storage.set("balnex:pools:v1:devnet", OLD_POOLS);
A.saveAddAttempt(A.buildAddAttempt({ ...fields(), signature: "SIG1", blockhash: "BH1" }));
t.ok("records: saved with strings (JSON-safe) and a submitted status", (() => { const a = A.getAddAttempts(WALLET)[0]; return a.status === "submitted" && a.inputRaw === "1000000" && a.lpBefore === "100" && a.signature === "SIG1" && a.cluster === "devnet"; })());
t.ok("backward compat: existing pool records are untouched byte for byte", storage.get("balnex:pools:v1:devnet") === OLD_POOLS);
t.ok("records: survive a reload (read back from storage)", A.getAddAttempts(WALLET).length === 1 && JSON.parse([...storage.entries()].find(([k]) => k.includes("liquidity-adds"))[1])[0].signature === "SIG1");
t.ok("duplicate protection: unresolved add blocks that wallet+pool only", A.getUnresolvedAdd(WALLET, "POOL1")?.signature === "SIG1" && A.getUnresolvedAdd(WALLET, "POOL2") === null && A.getUnresolvedAdd(OTHER, "POOL1") === null);
A.updateAddAttempt(WALLET, "POOL1", { status: "failed" });
t.ok("a failed attempt no longer blocks, but is still shown", A.getUnresolvedAdd(WALLET, "POOL1") === null && A.getAddAttemptToShow(WALLET, "POOL1")?.status === "failed");
A.removeAddAttempt(WALLET, "POOL1");
t.ok("dismissing removes the record", A.getAddAttempts(WALLET).length === 0);
storage.set("balnex:liquidity-adds:v1:devnet", "not json");
t.ok("corrupt storage reads as empty rather than throwing", A.getAddAttempts(WALLET).length === 0);

// ---------- verification ----------
t.ok("evaluate: LP increase is success with the exact amount", (() => { const e = A.evaluateAdd(100n, 107n); return e.state === "ok" && e.received === 7n; })());
t.ok("evaluate: no LP increase is NOT success", A.evaluateAdd(100n, 100n).state === "not_visible");

const att = (o = {}) => ({ signature: "SIG", blockhash: "BH1", lpBefore: "100", ...o });
const vconn = (o = {}) => ({
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); if (o.statusHangs) return new Promise(() => {}); return { value: [o.status === undefined ? { confirmationStatus: "confirmed" } : o.status] }; },
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
});
const lpAt = (n) => async () => BigInt(n);
{ const r = await A.resolveAddAttempt(vconn(), att(), { readLpRaw: lpAt(107) });
  t.ok("resolve: confirmed + LP up -> verified with the received amount", r.status === "verified" && r.received === 7n); }
{ const r = await A.resolveAddAttempt(vconn(), att(), { readLpRaw: lpAt(100) });
  t.ok("verification failure: confirmed but LP not visible -> 'confirmed' (not verified, not failed)", r.status === "confirmed"); }
{ const r = await A.resolveAddAttempt(vconn({ status: { err: { InstructionError: [0, { Custom: 6001 }] }, confirmationStatus: "confirmed" } }), att(), { readLpRaw: lpAt(100) });
  t.ok("resolve: on-chain error -> failed", r.status === "failed"); }
{ const r = await A.resolveAddAttempt(vconn({ status: null }), att(), { readLpRaw: lpAt(100) });
  t.ok("resolve: not found and blockhash still valid -> still submitted (may land)", r.status === "submitted"); }
{ const r = await A.resolveAddAttempt(vconn({ status: null, blockhashValid: false }), att(), { readLpRaw: lpAt(100) });
  t.ok("resolve: not found and blockhash dead -> expired", r.status === "expired"); }
{ const r = await A.resolveAddAttempt(vconn({ status: { confirmationStatus: "processed" } }), att({ blockhash: null }), { readLpRaw: lpAt(100) });
  t.ok("resolve: processed only is not final", r.status === "submitted"); }
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
t.ok("RPC error during status lookup propagates (never turned into a verdict)", (await rejects(A.resolveAddAttempt(vconn({ statusThrows: true }), att(), { readLpRaw: lpAt(1) })))?.message === "rpc down");
t.ok("RPC timeout during status lookup propagates", (await rejects(A.resolveAddAttempt(vconn({ statusHangs: true }), att(), { readLpRaw: lpAt(1), timeoutMs: 30 })))?.isTimeout === true);
t.ok("RPC error reading LP propagates", (await rejects(A.resolveAddAttempt(vconn(), att(), { readLpRaw: async () => { throw new Error("lp rpc down"); } })))?.message === "lp rpc down");

// ---------- submit flow (real txRunner, fake everything else) ----------
const legacyTx = { compileMessage: () => ({ recentBlockhash: "BH1" }) };
const signedTx = { signatures: [SIGBYTES], serialize: () => new Uint8Array(1) };
const signOk = async () => signedTx;
const conn = (o = {}) => ({
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
  sendRawTransaction: async () => { o.sent = (o.sent || 0) + 1; o.atSend = A.getAddAttempts(WALLET)[0] || null; if (o.sendThrows) throw o.sendThrows; return "SIG"; },
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); return { value: [o.status === undefined ? { confirmationStatus: "confirmed" } : o.status] }; },
});
const lpSeq = (...values) => { let i = 0; return async () => BigInt(values[Math.min(i++, values.length - 1)]); };
const run = (c, o = {}) => A.submitAndVerifyAdd({
  connection: c, transaction: legacyTx, signTransaction: o.sign || signOk, signSendConfirm: o.runner || R.signSendConfirm,
  attemptFields: fields(), blockhash: "BH1", readLpRaw: o.readLp || lpAt(107), timeoutMs: 200,
});

reset();
{ const o = {}; const r = await run(conn(o));
  const a = A.getAddAttempts(WALLET)[0];
  t.ok("success: resolves with the signature and the LP actually received", r.signature === "SIG" && r.received === 7n && o.sent === 1);
  t.ok("success: record ends verified with the amount, nothing left blocking", a.status === "verified" && a.received === "7" && A.getUnresolvedAdd(WALLET, "POOL1") === null); }

reset();
{ const o = {}; const e = await rejects(run(conn(o), { sign: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }));
  t.ok("wallet rejection: classified, nothing sent, no record", e?.kind === "rejected" && !o.sent && A.getAddAttempts(WALLET).length === 0 && /Nothing was sent/.test(e.message)); }

reset();
{ let asked = 0; const e = await rejects(run(conn({ blockhashValid: false }), { sign: async () => { asked++; return signedTx; } }));
  t.ok("failure before submission (stale blockhash): wallet not asked, no record", e?.kind === "rpc_before_submission" && asked === 0 && A.getAddAttempts(WALLET).length === 0); }

reset();
{ const o = { sendThrows: Object.assign(new Error("Simulation failed"), { name: "SendTransactionError", logs: ["Program log: ExceededSlippage"] }) };
  const e = await rejects(run(conn(o)));
  t.ok("RPC preflight rejection: definite failure, record removed", e?.kind === "rpc_before_submission" && A.getAddAttempts(WALLET).length === 0);
  t.ok("…but the record (with the signature) existed BEFORE the broadcast", o.atSend?.signature === SIG_B58 && o.atSend?.status === "submitted"); }

reset();
{ const o = { sendThrows: new TypeError("fetch failed"), status: null }; const e = await rejects(run(conn(o)));
  const a = A.getAddAttempts(WALLET)[0];
  t.ok("RPC error during send: UNCERTAIN, never reported as a definite failure", e?.kind === "submission_uncertain" && /may or may not/.test(e.message));
  t.ok("signature preserved and the add is blocked (duplicate protection)", a?.signature === SIG_B58 && a.status === "submitted" && A.getUnresolvedAdd(WALLET, "POOL1") !== null); }

reset();
{ const e = await rejects(run(conn({ status: { err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: "confirmed" } })));
  const a = A.getAddAttempts(WALLET)[0];
  t.ok("failure after submission: failed_onchain, 'no liquidity was added'", e?.kind === "failed_onchain" && /No liquidity was added/.test(e.message));
  t.ok("…record kept as failed with the signature; retry allowed", a.status === "failed" && a.signature === "SIG" && A.getUnresolvedAdd(WALLET, "POOL1") === null); }

const throwing = (stage, message, details) => async ({ onSubmitted }) => { onSubmitted("SIGX", "BH1"); throw new R.StageError(stage, message, details); };
reset();
{ const e = await rejects(run(conn({ status: null }), { runner: throwing("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  const a = A.getAddAttempts(WALLET)[0];
  t.ok("confirmation timeout: uncertain, NOT failed", e?.kind === "confirmation_timeout" && /may still land/.test(e.message) && e.signature === "SIGX");
  t.ok("confirmation timeout: signature kept, still blocking", a.signature === "SIGX" && a.status === "submitted" && A.getUnresolvedAdd(WALLET, "POOL1")); }

reset();
{ const e = await rejects(run(conn({ status: { confirmationStatus: "confirmed" } }), { runner: throwing("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }), readLp: lpAt(107) }));
  t.ok("a timeout that the chain then settles is recorded as verified (recheck-once behaviour)", A.getAddAttempts(WALLET)[0].status === "verified" && e?.kind === "confirmation_timeout"); }

reset();
{ const e = await rejects(run(conn({ status: null }), { runner: throwing("confirmation", "Couldn't check the transaction status: rpc down", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  t.ok("RPC error after possible submission: uncertain, record kept as submitted", e?.kind === "confirmation_timeout" && A.getAddAttempts(WALLET)[0].status === "submitted"); }

reset();
{ const e = await rejects(run(conn(), { readLp: lpAt(100) }));
  t.ok("confirmed but LP not increased: 'unverified', never success", e?.kind === "unverified" && /Confirmed, but not verified/.test(e.message) && e.signature === "SIG");
  t.ok("…record is 'confirmed' and still blocks a second add", A.getAddAttempts(WALLET)[0].status === "confirmed" && A.getUnresolvedAdd(WALLET, "POOL1")); }

reset();
{ const e = await rejects(run(conn(), { readLp: async () => { throw new Error("lp rpc down"); } }));
  t.ok("RPC error during final verification: unverified (not success, not failure)", e?.kind === "unverified" && A.getAddAttempts(WALLET)[0].status === "confirmed"); }

reset();
{ const e = await rejects(run(conn(), { runner: async () => { throw new R.StageError("signing", "Phantom returned its internal error (-32603) while signing. Nothing was submitted.", { submitted: false, cause: { code: -32603 } }); } }));
  t.ok("Phantom -32603: signing_failed, nothing sent, no record", e?.kind === "signing_failed" && A.getAddAttempts(WALLET).length === 0); }

// duplicate protection at the storage level: a second add is detectable while the first is unresolved
reset();
{ await rejects(run(conn({ sendThrows: new TypeError("fetch failed"), status: null })));
  t.ok("duplicate protection: after an uncertain add the pool reports an unresolved attempt", A.getUnresolvedAdd(WALLET, "POOL1")?.signature === SIG_B58);
  const rc = await A.resolveAddAttempt(vconn({ status: { confirmationStatus: "confirmed" } }), A.getUnresolvedAdd(WALLET, "POOL1"), { readLpRaw: lpAt(120) });
  A.updateAddAttempt(WALLET, "POOL1", { status: rc.status });
  t.ok("recheck resolves it and unblocks the pool", rc.status === "verified" && A.getUnresolvedAdd(WALLET, "POOL1") === null); }

// ---------- error classification ----------
const SE = (stage, message, d) => new R.StageError(stage, message, d);
t.ok("classify: simulation failure is a pre-send failure", A.classifyAddError(SE("simulation", "Simulation failed", { submitted: false })).kind === "rpc_before_submission");
t.ok("classify: expired confirmation is uncertain", A.classifyAddError(SE("confirmation", "The transaction expired before the network confirmed it.", { submitted: true })).submittedUnknown === true);
t.ok("classify: unknown with submitted=false is not 'maybe landed'", A.classifyAddError(SE("unknown", "x", { submitted: false })).submittedUnknown === false);

// ---------- transaction preparation (fake Raydium; the real prepareAddLiquidity code runs) ----------
globalThis.__A = A;
globalThis.__R = R;
const rayPrelude = `
const { computePair, withCap, addSlippageBps, checkPlanAgainstTransaction } = globalThis.__A;
const StageError = globalThis.__R.StageError;
class PublicKey { constructor(v) { if (v === "bad") throw new Error("Invalid public key"); this.v = v; } equals(o) { return o?.v === this.v || o?.id === this.v; } toBase58() { return this.v; } }
class BN { constructor(v) { this.v = BigInt(v); } toString() { return this.v.toString(); } }
${fs.readFileSync("src/lib/solAmount.js", "utf8").replace(/^export /gm, "")}
`;
const RAY = await loadSrc("lib/raydium.js", rayPrelude);
const CPMM = "CPMMPROGRAM";
const sdk = { DEVNET_PROGRAM_ID: { CREATE_CPMM_POOL_PROGRAM: { v: CPMM, equals: (o) => o?.v === CPMM, toBase58: () => CPMM } }, CREATE_CPMM_POOL_PROGRAM: { toBase58: () => "MAINNET" }, Percent: class { constructor(n, d) { this.n = n; this.d = d; } }, TxVersion: { V0: 0 }, BN: class { constructor(v) { this.v = BigInt(v); } toString() { return this.v.toString(); } } };
const rpcData = { baseReserve: { toString: () => POOL.reserveA.toString() }, quoteReserve: { toString: () => POOL.reserveB.toString() }, lpAmount: { toString: () => POOL.lpSupply.toString() } };
const fakeRaydium = (o = {}) => {
  const calls = { add: [], read: 0 };
  return {
    calls,
    connection: { getAccountInfo: async () => (o.noAccount ? null : { owner: { equals: (k) => (o.wrongOwner ? false : k.v === CPMM) } }) },
    cpmm: {
      getPoolInfoFromRpc: async () => { calls.read++; if (o.rpcThrows) throw new Error("rpc down"); return { poolInfo: o.poolInfo || poolInfo(), poolKeys: { id: "keys" }, rpcData }; },
      addLiquidity: async (params) => {
        calls.add.push(params);
        if (o.buildThrows) throw new Error("sdk exploded");
        const lp = BigInt(params.computeResult.liquidity.toString());
        const a = params.baseIn ? params.computeResult.inputAmountFee.amount : params.computeResult.anotherAmount.amount;
        const b = params.baseIn ? params.computeResult.anotherAmount.amount : params.computeResult.inputAmountFee.amount;
        return { transaction: v0(depositData(o.mutateLp ? lp + 1n : lp, BigInt(a.toString()), BigInt(b.toString()))) };
      },
    },
  };
};
const prep = (ray, o = {}) => RAY.prepareAddLiquidity(ray, { poolId: "POOL1", inputRaw: 1_000_000n, baseIn: true, slippagePercent: 1, sdk, ...o });

{ const ray = fakeRaydium(); const r = await prep(ray);
  const call = ray.calls.add[0];
  t.ok("prepare: reads the LIVE pool state from the chain (no cached/fabricated reserves)", ray.calls.read === 1 && r.plan.reserveA === POOL.reserveA && r.plan.lpSupply === POOL.lpSupply);
  t.ok("prepare: amounts come from the pool ratio", r.plan.otherRaw === 50_000n && r.plan.inputRaw === 1_000_000n);
  t.ok("prepare: slippage ceilings on both tokens, exact LP", r.plan.capInRaw === 1_010_000n && r.plan.capOtherRaw === 50_500n && call.computeResult.liquidity.toString() === r.plan.lpRaw.toString());
  t.ok("prepare: SDK receives the real pool objects, V0, and the slippage percent", call.poolKeys.id === "keys" && call.txVersion === 0 && call.slippage.n === 100 && call.slippage.d === 10000 && call.baseIn === true);
  t.ok("prepare: the built transaction's deposit instruction was decoded and matched", r.programId === CPMM && A.checkPlanAgainstTransaction(r.built.transaction, CPMM, r.plan).length === 0); }
{ const ray = fakeRaydium(); const r = await prep(ray, { inputRaw: 1_000_000_000n, baseIn: false });
  t.ok("prepare: typing the SOL side (baseIn false) works the other way round", r.plan.otherRaw === 20_000_000_000n && ray.calls.add[0].baseIn === false); }
const prepFails = async (ray, o) => { try { await prep(ray, o); return null; } catch (e) { return e; } };
{ const e = await prepFails(fakeRaydium({ mutateLp: true }));
  t.ok("prepare: a transaction that doesn't match the preview is refused before signing", e?.stage === "prepare" && /doesn't match the preview/.test(e.message) && e.details.submitted === false); }
{ const e = await prepFails(fakeRaydium({ buildThrows: true }));
  t.ok("prepare: SDK build errors are reported as nothing-sent prepare errors", e?.stage === "prepare" && /sdk exploded/.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ rpcThrows: true }));
  t.ok("RPC error reading the pool: prepare error, nothing sent", e?.stage === "prepare" && /rpc down/.test(e.message) && e.details.submitted === false); }
{ const e = await prepFails(fakeRaydium({ wrongOwner: true }));
  t.ok("pool selection: an address that isn't a CPMM pool on this cluster is rejected", e?.stage === "prepare" && /isn't a Raydium CPMM pool on Solana devnet/.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ noAccount: true }));
  t.ok("pool selection: a missing account is reported, not invented", /No pool exists/.test(e?.message || "")); }
{ const e = await prepFails(fakeRaydium(), { poolId: "bad" });
  t.ok("pool selection: a malformed address is rejected before any RPC call", /valid pool address/.test(e?.message || "")); }
{ const info = poolInfo({ mintA: { ...poolInfo().mintA, extensions: { feeConfig: { x: 1 } } } }); const ray = fakeRaydium({ poolInfo: info }); const e = await prepFails(ray);
  t.ok("prepare: transfer-fee tokens are refused rather than mis-calculated", /transfer fee/.test(e?.message || "") && ray.calls.add.length === 0); }
{ const e = await prepFails(fakeRaydium(), { inputRaw: 0n });
  t.ok("prepare: zero amount never reaches the SDK", e?.stage === "prepare"); }
{ const ray = fakeRaydium(); const state = await RAY.loadPoolState(ray, ray.connection, "POOL1", sdk);
  t.ok("loadPoolState: exact BigInt reserves and supply from the pool account", state.reserveA === POOL.reserveA && state.reserveB === POOL.reserveB && state.lpSupply === POOL.lpSupply && state.programId === CPMM); }

// ---------- wallet balances ----------
const PBPrelude = `class PublicKey { constructor(v) { this.v = v; } }`;
const PB = await loadSrc("lib/poolBalances.js", PBPrelude);
const accounts = (...amounts) => ({ value: amounts.map((a) => ({ account: { data: { parsed: { info: { tokenAmount: { amount: String(a) } } } } } })) });
const bconn = (o = {}) => ({
  getBalance: async () => { if (o.solThrows) throw new Error("rpc down"); return 2_500_000_000; },
  getParsedTokenAccountsByOwner: async (_o, { mint }) => { if (o.tokThrows) throw new Error("rate limited"); return accounts(...(o.split ? [100, 250] : [1_000_000])); },
});
{ const b = await PB.fetchPoolBalances(bconn(), { owner: 1 }, { mints: ["M1", "M1", "M2"], lpMint: "LP" });
  t.ok("balances: SOL lamports, token raw per mint (de-duplicated) and LP", b.sol === 2_500_000_000n && b.tokens.M1 === 1_000_000n && b.tokens.M2 === 1_000_000n && b.lp === 1_000_000n); }
{ const b = await PB.fetchPoolBalances(bconn({ split: true }), { owner: 1 }, { mints: ["M1"] });
  t.ok("balances: several token accounts for one mint are summed", b.tokens.M1 === 350n && b.lp === 0n); }
t.ok("balances: an RPC error is thrown, never shown as a zero balance", (await rejects(PB.fetchPoolBalances(bconn({ tokThrows: true }), { owner: 1 }, { mints: ["M1"] })))?.message === "rate limited");
t.ok("balances: an RPC error on SOL is thrown too", (await rejects(PB.fetchPoolBalances(bconn({ solThrows: true }), { owner: 1 }, { mints: ["M1"] })))?.message === "rpc down");

process.exit(t.done("addLiquidity (mocked)") ? 1 : 0);
