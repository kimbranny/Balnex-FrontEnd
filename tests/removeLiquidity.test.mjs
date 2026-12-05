// Remove-liquidity tests. EVERYTHING HERE IS MOCKED: fake connections, fake wallet, fake pool state and
// a fake Raydium object that records what it is asked to build. The real shared runner
// (lib/txRunner.js) is exercised, but no RPC, wallet, SDK or chain is involved, so none of this
// proves on-chain behaviour or real Raydium compatibility.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";

const runnerPrelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", runnerPrelude);
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const M = await loadSrc("lib/removeLiquidity.js", tokenSrc.replace("${CLUSTER}", "devnet"));
const A = await loadSrc("lib/addLiquidity.js", tokenSrc.replace("${CLUSTER}", "devnet"));
const t = makeRunner();
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---------- LP accounts: associated vs other ----------
{ const v = M.lpAccountView([{ address: "ATA", amountRaw: "700" }, { address: "OTHER1", amountRaw: "200" }, { address: "OTHER2", amountRaw: "0" }], "ATA");
  t.ok("LP accounts: only the associated account is withdrawable", v.withdrawableRaw === 700n);
  t.ok("LP accounts: LP elsewhere is reported separately, not counted", v.otherRaw === 200n && v.other.length === 1 && v.totalRaw === 900n);
  t.ok("LP accounts: no associated account -> nothing withdrawable (balance mismatch case)", M.lpAccountView([{ address: "X", amountRaw: "500" }], "ATA").withdrawableRaw === 0n);
  t.ok("LP accounts: no accounts at all is zero, not an error", M.lpAccountView([], "ATA").totalRaw === 0n); }
t.ok("burn: 25/50/75/100% of the withdrawable balance", [25, 50, 75, 100].map((p) => String(M.burnForPercent(1000n, p))).join() === "250,500,750,1000");
t.ok("burn: rounds down and never exceeds the available balance", M.burnForPercent(999n, 50) === 499n && M.burnForPercent(7n, 100) === 7n);
t.ok("burn: invalid percentages burn nothing", [0, -5, 101, 12.5, NaN].every((p) => M.burnForPercent(1000n, p) === 0n));
t.ok("burn: exact beyond 2^53", M.burnForPercent(123456789012345678901234567890n, 100) === 123456789012345678901234567890n);

// ---------- exact amounts and slippage ----------
// pool: 1,000,000 token (6 dp) vs 50 SOL (9 dp), LP supply 1e12
const POOL = { baseReserve: 1_000_000_000_000n, quoteReserve: 50_000_000_000n, lpSupply: 10n ** 12n };
{ const c = M.computeWithdraw({ ...POOL, burnRaw: 1_000_000_000n, bps: 100 }); // 0.1% of the pool
  t.ok("withdraw: exact share of each reserve (decimal-correct across 6 and 9 dp)", c.ok && c.estARaw === 1_000_000_000n && c.estBRaw === 50_000_000n);
  t.ok("withdraw: 1% slippage minimums are floor(est * 0.99)", c.minARaw === 990_000_000n && c.minBRaw === 49_500_000n); }
{ const c = M.computeWithdraw({ baseReserve: 1001n, quoteReserve: 7n, lpSupply: 1000n, burnRaw: 3n, bps: 50 });
  t.ok("withdraw: amounts round DOWN (the program never pays more than your share)", c.estARaw === 3n && c.estBRaw === 0n && c.minARaw === 2n); }
t.ok("withdraw: 0% slippage means minimum == estimate", (() => { const c = M.computeWithdraw({ ...POOL, burnRaw: 123_456n, bps: 0 }); return c.minARaw === c.estARaw && c.minBRaw === c.estBRaw; })());
t.ok("withdraw: exact beyond 2^53", (() => { const big = 10n ** 18n; const c = M.computeWithdraw({ baseReserve: big * 2n, quoteReserve: big, lpSupply: big, burnRaw: big / 3n, bps: 0 }); return c.estARaw === (big / 3n) * 2n && c.estBRaw === big / 3n; })());
t.ok("withdraw: zero burn, empty supply and over-burn are refused", [0n].every((b) => !M.computeWithdraw({ ...POOL, burnRaw: b, bps: 100 }).ok) && !M.computeWithdraw({ baseReserve: 1n, quoteReserve: 1n, lpSupply: 0n, burnRaw: 1n, bps: 0 }).ok && !M.computeWithdraw({ ...POOL, burnRaw: POOL.lpSupply + 1n, bps: 0 }).ok);
t.ok("slippage option -> basis points", M.removeSlippageBps(0.5) === 50 && M.removeSlippageBps(1) === 100 && M.removeSlippageBps(3) === 300);

// ---------- instruction decoding / preview mismatch ----------
const PROG = "CPMMPROGRAM";
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const withdrawData = (lp, a, b) => Uint8Array.from([183, 18, 70, 156, 148, 109, 161, 34, ...u64(lp), ...u64(a), ...u64(b)]);
const key = (id) => ({ toBase58: () => id });
const v0 = (data, programId = PROG) => ({ message: { staticAccountKeys: [key("payer"), key(programId)], compiledInstructions: [{ programIdIndex: 0, data: new Uint8Array(4) }, { programIdIndex: 1, data }] } });
const plan = { burnRaw: 1_000_000_000n, minARaw: 990_000_000n, minBRaw: 49_500_000n };
t.ok("decode: reads lpAmount/minA/minB from the withdraw instruction", (() => { const d = M.decodeWithdrawArgs(v0(withdrawData(1_000_000_000, 990_000_000, 49_500_000)).message, PROG); return d.lpAmount === 1_000_000_000n && d.minA === 990_000_000n && d.minB === 49_500_000n; })());
t.ok("plan check: matching transaction has no problems", M.checkWithdrawAgainstTransaction(v0(withdrawData(1_000_000_000, 990_000_000, 49_500_000)), PROG, plan).length === 0);
t.ok("plan check: a different LP amount blocks signing", M.checkWithdrawAgainstTransaction(v0(withdrawData(1_000_000_001, 990_000_000, 49_500_000)), PROG, plan).some((p) => /burns/.test(p)));
t.ok("plan check: lower minimums (weaker slippage protection) are caught", M.checkWithdrawAgainstTransaction(v0(withdrawData(1_000_000_000, 1, 1)), PROG, plan).length === 2);
t.ok("plan check: no withdraw instruction at all is a problem", M.checkWithdrawAgainstTransaction(v0(new Uint8Array(32)), PROG, plan).some((p) => /expected Raydium withdraw/.test(p)));
t.ok("plan check: a DEPOSIT instruction is not mistaken for a withdraw", M.checkWithdrawAgainstTransaction(v0(Uint8Array.from([242, 35, 198, 137, 82, 225, 242, 182, ...u64(1), ...u64(1), ...u64(1)])), PROG, plan).some((p) => /expected Raydium withdraw/.test(p)));
t.ok("plan check: same bytes sent to another program are ignored", M.checkWithdrawAgainstTransaction(v0(withdrawData(1_000_000_000, 990_000_000, 49_500_000), "Other"), PROG, plan).length === 1);
t.ok("plan check: a legacy transaction can't be checked, so it is refused", M.checkWithdrawAgainstTransaction({ compileMessage() {} }, PROG, plan).length === 1);

// ---------- recovery storage ----------
const WALLET = A.base58Encode(new Uint8Array(32).fill(7));
const OTHER = A.base58Encode(new Uint8Array(32).fill(9));
const SIGBYTES = new Uint8Array(64).fill(3);
const SIG_B58 = A.base58Encode(SIGBYTES);
const rplan = { burnRaw: 500n, estARaw: 5n, estBRaw: 6n, minARaw: 4n, minBRaw: 5n };
const fields = (o = {}) => ({ wallet: WALLET, poolId: "POOL1", mint: "MINT1", lpMint: "LPMINT", lpAccount: "ATA", plan: rplan, labels: { a: "BLX", b: "SOL" }, lpBefore: 1000n, percent: "50", slippage: 1, ...o });
const reset = () => storage.clear();

reset();
const OLD_POOLS = JSON.stringify([{ poolId: "POOL1", owner: WALLET, cluster: "devnet", mint: "MINT1", symbol: "BLX", tokenDeposited: "1", solDeposited: "1", createdAt: 1 }]);
storage.set("balnex:pools:v1:devnet", OLD_POOLS);
storage.set("balnex:liquidity-adds:v1:devnet", "[]");
M.saveRemoveAttempt(M.buildRemoveAttempt({ ...fields(), signature: "SIG1", blockhash: "BH1" }));
t.ok("records: saved JSON-safe with the signature, burn and baseline", (() => { const a = M.getRemoveAttempts(WALLET)[0]; return a.status === "submitted" && a.burnRaw === "500" && a.lpBefore === "1000" && a.signature === "SIG1" && a.lpAccount === "ATA"; })());
t.ok("backward compat: existing pool records and the add-liquidity store are untouched", storage.get("balnex:pools:v1:devnet") === OLD_POOLS && storage.get("balnex:liquidity-adds:v1:devnet") === "[]");
t.ok("records: persisted under their own key (survive a reload)", JSON.parse(storage.get("balnex:liquidity-removes:v1:devnet"))[0].signature === "SIG1");
t.ok("duplicate protection: unresolved withdrawal blocks that wallet+pool only", M.getUnresolvedRemove(WALLET, "POOL1")?.signature === "SIG1" && M.getUnresolvedRemove(WALLET, "POOL2") === null && M.getUnresolvedRemove(OTHER, "POOL1") === null);
M.updateRemoveAttempt(WALLET, "POOL1", { status: "failed" });
t.ok("a failed attempt no longer blocks but is still shown", M.getUnresolvedRemove(WALLET, "POOL1") === null && M.getRemoveAttemptToShow(WALLET, "POOL1")?.status === "failed");
M.removeRemoveAttempt(WALLET, "POOL1");
t.ok("dismissing removes the record", M.getRemoveAttempts(WALLET).length === 0);
storage.set("balnex:liquidity-removes:v1:devnet", "not json");
t.ok("corrupt storage reads as empty rather than throwing", M.getRemoveAttempts(WALLET).length === 0);

// ---------- verification / recheck outcomes ----------
t.ok("evaluate: LP dropped by the burn -> ok", M.evaluateRemove(1000n, 500n, 500n).state === "ok" && M.evaluateRemove(1000n, 400n, 500n).state === "ok");
t.ok("evaluate: no drop / partial drop -> NOT verified", M.evaluateRemove(1000n, 1000n, 500n).state === "not_visible" && M.evaluateRemove(1000n, 700n, 500n).state === "not_visible");
const att = (o = {}) => ({ signature: "SIG", blockhash: "BH1", lpBefore: "1000", burnRaw: "500", ...o });
const vconn = (o = {}) => ({
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); if (o.statusHangs) return new Promise(() => {}); return { value: [o.status === undefined ? { confirmationStatus: "confirmed" } : o.status] }; },
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
});
const lpAt = (n) => async () => BigInt(n);
t.ok("recheck: confirmed + LP dropped -> verified", (await M.resolveRemoveAttempt(vconn(), att(), { readLpRaw: lpAt(500) })).status === "verified");
t.ok("recheck: confirmed but LP unchanged -> 'confirmed' (not verified, not failed)", (await M.resolveRemoveAttempt(vconn(), att(), { readLpRaw: lpAt(1000) })).status === "confirmed");
t.ok("recheck: on-chain error -> failed", (await M.resolveRemoveAttempt(vconn({ status: { err: { InstructionError: [0, { Custom: 6001 }] }, confirmationStatus: "confirmed" } }), att(), { readLpRaw: lpAt(1000) })).status === "failed");
{ const r = await M.resolveRemoveAttempt(vconn({ status: { confirmationStatus: "processed" } }), att(), { readLpRaw: lpAt(1000) });
  t.ok("recheck: processed only -> pending, still submitted", r.status === "submitted" && r.pending === true); }
{ const r = await M.resolveRemoveAttempt(vconn({ status: null }), att(), { readLpRaw: lpAt(1000) });
  t.ok("recheck: not found, blockhash still valid -> submitted (may land)", r.status === "submitted" && r.pending === false); }
t.ok("recheck: not found, blockhash dead -> expired", (await M.resolveRemoveAttempt(vconn({ status: null, blockhashValid: false }), att(), { readLpRaw: lpAt(1000) })).status === "expired");
t.ok("recheck: RPC error propagates, never a verdict", (await rejects(M.resolveRemoveAttempt(vconn({ statusThrows: true }), att(), { readLpRaw: lpAt(1) })))?.message === "rpc down");
t.ok("recheck: RPC timeout propagates", (await rejects(M.resolveRemoveAttempt(vconn({ statusHangs: true }), att(), { readLpRaw: lpAt(1), timeoutMs: 30 })))?.isTimeout === true);
t.ok("recheck: RPC error reading LP propagates", (await rejects(M.resolveRemoveAttempt(vconn(), att(), { readLpRaw: async () => { throw new Error("lp down"); } })))?.message === "lp down");

// ---------- submit flow (real txRunner, fake everything else) ----------
const legacyTx = { compileMessage: () => ({ recentBlockhash: "BH1" }) };
const signedTx = { signatures: [SIGBYTES], serialize: () => new Uint8Array(1) };
const signOk = async () => signedTx;
const conn = (o = {}) => ({
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
  sendRawTransaction: async () => { o.sent = (o.sent || 0) + 1; o.atSend = M.getRemoveAttempts(WALLET)[0] || null; if (o.sendThrows) throw o.sendThrows; return "SIG"; },
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); return { value: [o.status === undefined ? { confirmationStatus: "confirmed" } : o.status] }; },
});
const run = (c, o = {}) => M.submitAndVerifyRemove({
  connection: c, transaction: legacyTx, signTransaction: o.sign || signOk, signSendConfirm: o.runner || R.signSendConfirm,
  attemptFields: fields(), blockhash: "BH1", readLpRaw: o.readLp || lpAt(500), timeoutMs: 200,
});

reset();
{ const o = {}; const r = await run(conn(o));
  const a = M.getRemoveAttempts(WALLET)[0];
  t.ok("success: signature + the LP balance read back after the withdrawal", r.signature === "SIG" && r.lpAfter === 500n && o.sent === 1);
  t.ok("success: record verified, nothing left blocking", a.status === "verified" && M.getUnresolvedRemove(WALLET, "POOL1") === null); }

reset();
{ const o = {}; const e = await rejects(run(conn(o), { sign: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }));
  t.ok("Phantom rejection: classified, nothing sent, no record, withdrawal wording", e?.kind === "rejected" && !o.sent && M.getRemoveAttempts(WALLET).length === 0 && /Nothing was withdrawn/.test(e.message) && !/pool/i.test(e.message)); }

reset();
{ let asked = 0; const e = await rejects(run(conn({ blockhashValid: false }), { sign: async () => { asked++; return signedTx; } }));
  t.ok("blockhash expiry before signing: wallet not asked, no record", e?.kind === "rpc_before_submission" && asked === 0 && M.getRemoveAttempts(WALLET).length === 0); }

reset();
{ const o = { sendThrows: Object.assign(new Error("Simulation failed"), { name: "SendTransactionError", logs: ["Program log: ExceededSlippage"] }) };
  const e = await rejects(run(conn(o)));
  t.ok("RPC preflight rejection: definite failure, record removed", e?.kind === "rpc_before_submission" && M.getRemoveAttempts(WALLET).length === 0);
  t.ok("…but the record (with the signature) existed BEFORE the broadcast", o.atSend?.signature === SIG_B58 && o.atSend?.status === "submitted"); }

reset();
{ const o = { sendThrows: new TypeError("fetch failed"), status: null }; const e = await rejects(run(conn(o)));
  const a = M.getRemoveAttempts(WALLET)[0];
  t.ok("submission timeout / RPC error: UNCERTAIN, never a definite failure", e?.kind === "submission_uncertain" && /may or may not/.test(e.message) && /Don't withdraw again/.test(e.message));
  t.ok("signature preserved; another withdrawal is blocked", a?.signature === SIG_B58 && a.status === "submitted" && M.getUnresolvedRemove(WALLET, "POOL1") !== null); }

reset();
{ const e = await rejects(run(conn({ status: { err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: "confirmed" } })));
  const a = M.getRemoveAttempts(WALLET)[0];
  t.ok("failure after submission: failed_onchain, 'nothing was withdrawn'", e?.kind === "failed_onchain" && /Nothing was withdrawn/.test(e.message));
  t.ok("…kept as failed with the signature; retry allowed", a.status === "failed" && M.getUnresolvedRemove(WALLET, "POOL1") === null); }

const throwing = (stage, message, details) => async ({ onSubmitted }) => { onSubmitted("SIGX", "BH1"); throw new R.StageError(stage, message, details); };
reset();
{ const e = await rejects(run(conn({ status: null }), { runner: throwing("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  const a = M.getRemoveAttempts(WALLET)[0];
  t.ok("confirmation timeout: uncertain, NOT failed, signature in the error and the record", e?.kind === "confirmation_timeout" && e.signature === "SIGX" && a.signature === "SIGX" && a.status === "submitted"); }
reset();
{ const e = await rejects(run(conn({ status: { confirmationStatus: "confirmed" } }), { runner: throwing("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }), readLp: lpAt(500) }));
  t.ok("a timeout the chain then settles is recorded as verified", M.getRemoveAttempts(WALLET)[0].status === "verified" && e?.kind === "confirmation_timeout"); }
reset();
{ const e = await rejects(run(conn(), { readLp: lpAt(1000) }));
  t.ok("confirmed but LP not reduced: 'unverified', never success, blocks another withdrawal", e?.kind === "unverified" && M.getRemoveAttempts(WALLET)[0].status === "confirmed" && M.getUnresolvedRemove(WALLET, "POOL1")); }
reset();
{ const e = await rejects(run(conn(), { readLp: async () => { throw new Error("lp rpc down"); } }));
  t.ok("RPC error during final verification: unverified (not success, not failure)", e?.kind === "unverified" && M.getRemoveAttempts(WALLET)[0].status === "confirmed"); }
reset();
{ const e = await rejects(run(conn(), { runner: async () => { throw new R.StageError("signing", "Phantom returned its internal error (-32603) while signing. Nothing was submitted.", { submitted: false, cause: { code: -32603 } }); } }));
  t.ok("Phantom -32603: signing_failed, nothing sent, no record", e?.kind === "signing_failed" && M.getRemoveAttempts(WALLET).length === 0); }
reset();
{ await rejects(run(conn({ sendThrows: new TypeError("fetch failed"), status: null })));
  t.ok("duplicate prevention: the uncertain withdrawal is unresolved until rechecked", M.getUnresolvedRemove(WALLET, "POOL1")?.signature === SIG_B58);
  const rc = await M.resolveRemoveAttempt(vconn({ status: { confirmationStatus: "confirmed" } }), M.getUnresolvedRemove(WALLET, "POOL1"), { readLpRaw: lpAt(500) });
  M.updateRemoveAttempt(WALLET, "POOL1", { status: rc.status });
  t.ok("recheck resolves it and unblocks the pool", rc.status === "verified" && M.getUnresolvedRemove(WALLET, "POOL1") === null); }

// ---------- error classification wording ----------
const SE = (stage, message, d) => new R.StageError(stage, message, d);
t.ok("classify: no message mentions pool creation", ["signing", "prepare", "simulation", "submission", "confirmation", "verification", "unknown"].every((s) => !/creat/i.test(JSON.stringify(M.classifyRemoveError(SE(s, "x", { submitted: false }))))));
t.ok("classify: expired confirmation is uncertain", M.classifyRemoveError(SE("confirmation", "The transaction expired before the network confirmed it.", { submitted: true })).submittedUnknown === true);

// ---------- launch unlocking ----------
const verifiedAttempt = { status: "verified", burnRaw: "1000", lpBefore: "1000" }; // burned everything withdrawable
t.ok("unlock: verified withdrawal + zero total LP -> unlock", M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "verified", totalLpRaw: 0n }));
t.ok("unlock: pool reserves are irrelevant (non-empty pool still unlocks)", M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "verified", totalLpRaw: 0n }) && M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "emptied", totalLpRaw: 0n }));
t.ok("partial withdrawal (LP remains) does NOT unlock", !M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "verified", totalLpRaw: 1n }));
t.ok("LP left in another account keeps the launch locked", !M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "verified", totalLpRaw: 200n }));
t.ok("unverified / failed / missing attempts never unlock", ["submitted", "confirmed", "failed", "expired"].every((status) => !M.canUnlockLaunch({ attempt: { ...verifiedAttempt, status }, verifiedStatus: "verified", totalLpRaw: 0n })) && !M.canUnlockLaunch({ attempt: null, verifiedStatus: "verified", totalLpRaw: 0n }));
t.ok("unreadable LP balance or pool status never unlocks", !M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "verified", totalLpRaw: undefined }) && !M.canUnlockLaunch({ attempt: verifiedAttempt, verifiedStatus: "error", totalLpRaw: 0n }));
t.ok("partial verified withdrawal + remaining LP moved away (total 0) does NOT unlock", !M.canUnlockLaunch({ attempt: { status: "verified", burnRaw: "500", lpBefore: "1000" }, verifiedStatus: "verified", totalLpRaw: 0n }));
t.ok("records without burn/lpBefore never unlock", !M.canUnlockLaunch({ attempt: { status: "verified" }, verifiedStatus: "verified", totalLpRaw: 0n }));
t.ok("unlock works from persisted state after a refresh", (() => { reset(); M.saveRemoveAttempt({ ...M.buildRemoveAttempt({ ...fields({ percent: "100", plan: { ...rplan, burnRaw: 1000n } }), signature: "S", blockhash: "B" }), status: "verified" }); return M.canUnlockLaunch({ attempt: M.getRemoveAttemptToShow(WALLET, "POOL1"), verifiedStatus: "verified", totalLpRaw: 0n }); })());

// ---------- prepareRemoveLiquidity (fake Raydium; the real code runs) ----------
globalThis.__A = A;
globalThis.__M = M;
globalThis.__R = R;
globalThis.__P = await loadSrc("lib/poolBuildMode.js");
const rayPrelude = `
const { computePair, withCap, addSlippageBps, checkPlanAgainstTransaction } = globalThis.__A;
const { burnForPercent, checkWithdrawAgainstTransaction, computeWithdraw, lpAccountView, removeSlippageBps } = globalThis.__M;
const StageError = globalThis.__R.StageError;
const { poolBuildsLegacyByDefault } = globalThis.__P;
class PublicKey { constructor(v) { if (v === "bad") throw new Error("Invalid public key"); this.v = v; } equals(o) { return o?.v === this.v || o?.id === this.v; } toBase58() { return this.v; } }
class BN { constructor(v) { this.v = BigInt(v); } toString() { return this.v.toString(); } }
const getAssociatedTokenAddressSync = (mint, owner) => ({ toBase58: () => "ATA_" + owner.v });
`;
const RAY = await loadSrc("lib/raydium.js", rayPrelude);
const CPMM = "CPMMPROGRAM";
const OWNER = { v: "WALLET" };
const sdk = { DEVNET_PROGRAM_ID: { CREATE_CPMM_POOL_PROGRAM: { v: CPMM, equals: (o) => o?.v === CPMM, toBase58: () => CPMM } }, CREATE_CPMM_POOL_PROGRAM: { toBase58: () => "MAINNET" }, Percent: class { constructor(n, d) { this.n = n; this.d = d; } }, TxVersion: { V0: 0, LEGACY: 1 } };
const WSOL = "So11111111111111111111111111111111111111112";
const poolInfo = (over = {}) => ({
  id: "POOL1",
  mintA: { address: "TOKMINT", decimals: 6, symbol: "BLX", programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", extensions: {} },
  mintB: { address: WSOL, decimals: 9, symbol: "WSOL", programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", extensions: {} },
  lpMint: { address: "LPMINT", decimals: 6 },
  ...over,
});
const rpcOf = (r) => ({ baseReserve: { toString: () => r.baseReserve.toString() }, quoteReserve: { toString: () => r.quoteReserve.toString() }, lpAmount: { toString: () => r.lpSupply.toString() } });
const fakeRaydium = (o = {}) => {
  const calls = { order: [], withdraw: [], reads: 0 };
  let reserves = { ...POOL };
  const lpAccounts = o.lpAccounts || [{ address: "ATA_WALLET", amount: "1000000000" }];
  return {
    calls,
    setReserves: (r) => { reserves = { ...r }; },
    account: o.noAccountApi ? undefined : {
      fetchWalletTokenAccounts: async (cfg) => { calls.order.push("refresh"); calls.refreshCfg = cfg; if (o.refreshThrows) throw new Error("accounts rpc down"); },
    },
    connection: {
      getLatestBlockhash: async () => ({ blockhash: "FRESH", lastValidBlockHeight: 99 }),
      getAccountInfo: async () => ({ owner: { equals: (k) => k.v === CPMM } }),
      getParsedTokenAccountsByOwner: async () => { if (o.lpThrows) throw new Error("lp rpc down"); return { value: lpAccounts.map((a) => ({ pubkey: { toBase58: () => a.address }, account: { data: { parsed: { info: { tokenAmount: { amount: a.amount } } } } } })) }; },
    },
    cpmm: {
      getPoolInfoFromRpc: async () => { calls.order.push("readPool"); calls.reads++; if (o.rpcThrows) throw new Error("rpc down"); return { poolInfo: o.poolInfo || poolInfo(), poolKeys: { id: "keys" }, rpcData: rpcOf(reserves) }; },
      withdrawLiquidity: async (params) => {
        calls.order.push("build");
        calls.withdraw.push(params);
        if (o.buildThrows) throw new Error("sdk exploded");
        // The real SDK re-reads the pool itself; model that (optionally after the pool moved).
        const r = o.sdkReserves ? o.sdkReserves() : reserves;
        const lp = BigInt(params.lpAmount.toString());
        const keep = 10000n - BigInt(params.slippage.n);
        const a = ((lp * BigInt(r.baseReserve)) / BigInt(r.lpSupply) * keep) / 10000n;
        const b = ((lp * BigInt(r.quoteReserve)) / BigInt(r.lpSupply) * keep) / 10000n;
        const tx = v0(withdrawData(o.mutateLp ? lp + 1n : lp, a, b));
        // The SDK's legacy build is a plain Transaction (no .message, no blockhash yet); it compiles to the same fields.
        if (params.txVersion === 1) return { signers: [], transaction: { recentBlockhash: o.noBlockhash ? undefined : "BH", feePayer: { equals: () => true }, compileMessage: () => tx.message } };
        return { transaction: tx };
      },
    },
  };
};
const prep = (ray, o = {}) => RAY.prepareRemoveLiquidity(ray, { poolId: "POOL1", owner: OWNER, percent: "50", slippagePercent: 1, sdk, ...o });
const prepFails = async (ray, o) => { try { await prep(ray, o); return null; } catch (e) { return e; } };

{ const ray = fakeRaydium(); const r = await prep(ray, { legacy: false });
  t.ok("Mainnet-style build (legacy:false) still asks the SDK for V0, unchanged", ray.calls.withdraw[0].txVersion === 0 && !!r.built.transaction.message); }
{ const ray = fakeRaydium({ noBlockhash: true }); const r = await prep(ray);
  t.ok("legacy build: the SDK transaction with no blockhash gets the fresh one; instructions are untouched", r.built.transaction.recentBlockhash === "FRESH" && M.checkWithdrawAgainstTransaction(r.built.transaction, CPMM, r.plan).length === 0); }
{ const ray = fakeRaydium(); const r = await prep(ray);
  t.ok("legacy transaction is checked against the preview by compiling it (matching LP amount and minimums pass)", M.checkWithdrawAgainstTransaction(r.built.transaction, CPMM, r.plan).length === 0);
  const wrong = { ...r.plan, burnRaw: r.plan.burnRaw + 1n };
  t.ok("legacy transaction with a different LP amount is still blocked", M.checkWithdrawAgainstTransaction(r.built.transaction, CPMM, wrong).some((p) => /burns/.test(p)));
  const e = await prepFails(fakeRaydium({ mutateLp: true }));
  t.ok("preview mismatch on a legacy build is blocked before signing, exactly as for V0", e?.stage === "prepare" && /doesn't match the preview/.test(e.message)); }

{ const ray = fakeRaydium(); const r = await prep(ray);
  t.ok("LP refresh: wallet token accounts are force-refreshed BEFORE the pool is read and the tx is built", ray.calls.order.join() === "refresh,readPool,build" && ray.calls.refreshCfg?.forceUpdate === true && ray.calls.refreshCfg?.commitment === "confirmed");
  t.ok("fresh state: the pool is read from the chain at prepare time", ray.calls.reads === 1 && r.plan.reserveA === POOL.baseReserve);
  t.ok("associated account: the burn is a % of the ASSOCIATED balance", r.lpView.ata === "ATA_WALLET" && r.plan.burnRaw === 500_000_000n && r.plan.lpWithdrawableRaw === 1_000_000_000n);
  t.ok("amounts: exact estimates and slippage minimums from the pool's reserves", r.plan.estARaw === 500_000_000n && r.plan.minARaw === 495_000_000n && r.plan.minBRaw === 24_750_000n);
  t.ok("SDK receives the real pool objects, the exact LP amount, LEGACY (Devnet default) and slippage", ray.calls.withdraw[0].lpAmount.toString() === "500000000" && ray.calls.withdraw[0].txVersion === 1 && ray.calls.withdraw[0].slippage.n === 100 && ray.calls.withdraw[0].poolKeys.id === "keys");
  t.ok("preview == built transaction (decoded and matched)", M.checkWithdrawAgainstTransaction(r.built.transaction, CPMM, r.plan).length === 0); }

{ const ray = fakeRaydium({ lpAccounts: [{ address: "ATA_WALLET", amount: "600" }, { address: "OTHERACC", amount: "400" }] }); const r = await prep(ray, { percent: "100" });
  t.ok("balance mismatch: LP in another account is not burned from the associated one", r.plan.burnRaw === 600n && r.lpView.otherRaw === 400n && r.plan.burnRaw <= r.lpView.withdrawableRaw); }
{ const e = await prepFails(fakeRaydium({ lpAccounts: [{ address: "OTHERACC", amount: "400" }] }));
  t.ok("LP only outside the associated account: refused with an explanation, nothing built", e?.stage === "prepare" && /associated LP account/.test(e.message) && e.details.submitted === false); }
{ const ray = fakeRaydium({ lpAccounts: [] }); const e = await prepFails(ray);
  t.ok("no LP at all: refused, nothing built", /holds no LP/.test(e?.message || "") && ray.calls.withdraw.length === 0); }
{ const ray = fakeRaydium({ refreshThrows: true }); const e = await prepFails(ray);
  t.ok("LP refresh failure: prepare error, the pool is never built", e?.stage === "prepare" && /refresh your token accounts/.test(e.message) && ray.calls.withdraw.length === 0); }
{ const e = await prepFails(fakeRaydium({ noAccountApi: true }));
  t.ok("a Raydium object without the refresh API is refused rather than guessed at", e?.stage === "prepare" && /refresh your token accounts/.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ lpThrows: true }));
  t.ok("RPC error reading the LP balance: prepare error, nothing sent", e?.stage === "prepare" && /lp rpc down/.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ rpcThrows: true }));
  t.ok("RPC error reading the pool: prepare error, nothing sent", e?.stage === "prepare" && /rpc down/.test(e.message) && e.details.submitted === false); }
{ const e = await prepFails(fakeRaydium({ mutateLp: true }));
  t.ok("preview mismatch (different LP amount): blocked before signing", e?.stage === "prepare" && /doesn't match the preview/.test(e.message) && /burns/.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ sdkReserves: () => ({ baseReserve: POOL.baseReserve * 2n, quoteReserve: POOL.quoteReserve, lpSupply: POOL.lpSupply }) }));
  t.ok("pool moved between reads: minimums disagree -> blocked, user told to review again", e?.stage === "prepare" && /doesn't match the preview/.test(e.message) && /review again/i.test(e.message)); }
{ const e = await prepFails(fakeRaydium({ buildThrows: true }));
  t.ok("SDK build errors: nothing-sent prepare error", e?.stage === "prepare" && /sdk exploded/.test(e.message)); }
{ const ray = fakeRaydium({ poolInfo: poolInfo({ mintA: { ...poolInfo().mintA, extensions: { feeConfig: { x: 1 } } } }) }); const e = await prepFails(ray);
  t.ok("transfer-fee tokens refused rather than mis-calculated", /transfer fee/.test(e?.message || "") && ray.calls.withdraw.length === 0); }
{ const e = await prepFails(fakeRaydium(), { percent: "0" });
  t.ok("zero percent never reaches the SDK", e?.stage === "prepare"); }
{ const ray = fakeRaydium(); await prep(ray); ray.setReserves({ baseReserve: POOL.baseReserve * 2n, quoteReserve: POOL.quoteReserve * 2n, lpSupply: POOL.lpSupply }); const r2 = await prep(ray);
  t.ok("no stale data: a second prepare uses the pool's NEW reserves", r2.plan.reserveA === POOL.baseReserve * 2n && r2.plan.estARaw === 1_000_000_000n && ray.calls.reads === 2); }
{ const ray = fakeRaydium(); const v = await RAY.readLpAccounts(ray.connection, OWNER, "LPMINT");
  t.ok("readLpAccounts: associated address derived, balance split reported", v.ata === "ATA_WALLET" && v.withdrawableRaw === 1_000_000_000n && v.otherRaw === 0n); }

// ---------- cross-flow guard (deposit vs withdrawal) ----------
const G = await loadSrc("lib/liquidityGuard.js", `const ADD_ATTEMPTS_EVENT=globalThis.__A.ADD_ATTEMPTS_EVENT,getUnresolvedAdd=globalThis.__A.getUnresolvedAdd,REMOVE_ATTEMPTS_EVENT=globalThis.__M.REMOVE_ATTEMPTS_EVENT,getUnresolvedRemove=globalThis.__M.getUnresolvedRemove;`);
const addFields = () => ({ wallet: WALLET, poolId: "POOL1", lpMint: "LPMINT", plan: { baseIn: true, inputRaw: 1n, otherRaw: 1n, capInRaw: 1n, capOtherRaw: 1n, lpRaw: 1n }, labels: { a: "BLX", b: "SOL" }, lpBefore: 100n, slippage: 1 });
{ reset();
  t.ok("guard: nothing pending -> neither flow blocked", G.otherFlowBlock("deposit", WALLET, "POOL1") === "" && G.otherFlowBlock("withdrawal", WALLET, "POOL1") === "");
  M.saveRemoveAttempt(M.buildRemoveAttempt({ ...fields(), signature: "R1", blockhash: "B" }));
  t.ok("guard: unresolved withdrawal blocks a deposit into the same pool", /withdrawal/.test(G.otherFlowBlock("deposit", WALLET, "POOL1")));
  t.ok("guard: ...but not a different pool, and not the withdrawal flow itself", G.otherFlowBlock("deposit", WALLET, "POOL2") === "" && G.otherFlowBlock("withdrawal", WALLET, "POOL1") === "");
  M.updateRemoveAttempt(WALLET, "POOL1", { status: "failed" });
  t.ok("guard: a definitely-failed withdrawal no longer blocks", G.otherFlowBlock("deposit", WALLET, "POOL1") === "");
  A.saveAddAttempt(A.buildAddAttempt({ ...addFields(), signature: "A1", blockhash: "B" }));
  t.ok("guard: unresolved deposit blocks a withdrawal from the same pool", /deposit/.test(G.otherFlowBlock("withdrawal", WALLET, "POOL1")));
  A.updateAddAttempt(WALLET, "POOL1", { status: "verified" });
  t.ok("guard: a verified deposit no longer blocks", G.otherFlowBlock("withdrawal", WALLET, "POOL1") === "");
  t.ok("guard: both events are exported for UI listeners", G.LIQUIDITY_ATTEMPT_EVENTS.length === 2); }

process.exit(t.done("removeLiquidity (mocked)") ? 1 : 0);
