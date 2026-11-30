import { loadSrc, makeRunner } from "./load.mjs";
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", prelude);
const L = await loadSrc("lib/liquidityMath.js");
const t = makeRunner();

const tx = { version: 0, message: { recentBlockhash: "bh" }, serialize: () => new Uint8Array(1) };
const mkConn = (o = {}) => ({
  isBlockhashValid: async () => ({ value: o.valid ?? true }),
  sendRawTransaction: async () => { o.sent = (o.sent || 0) + 1; return "SIG"; },
  getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed" }] }),
});
const err32603 = Object.assign(new Error("Unexpected error"), { code: -32603, name: "WalletSignTransactionError" });

// 1. -32603 -> exactly ONE wallet request, no automatic second method, nothing submitted
{ let signCalls = 0, sendCalls = 0; const o = {}; const c = mkConn(o);
  let thrown; try { await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: async () => { signCalls++; throw err32603; }, sendTransaction: async () => { sendCalls++; return "S"; } }); } catch (e) { thrown = e; }
  t.ok("-32603: one signTransaction request only", signCalls === 1, signCalls);
  t.ok("-32603: no automatic sign-and-send", sendCalls === 0, sendCalls);
  t.ok("-32603: reported as signing stage, submitted=false, nothing sent", thrown?.stage === "signing" && thrown.details.submitted === false && !o.sent);
  t.ok("-32603: flagged phantomInternal", thrown?.details.phantomInternal === true); }
// 2. user reject
{ let thrown; try { await R.signSendConfirm({ connection: mkConn(), transaction: tx, signTransaction: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }); } catch (e) { thrown = e; }
  t.ok("user rejection is a signing failure, submitted=false", thrown?.stage === "signing" && thrown.details.submitted === false && /cancelled/.test(thrown.message)); }
// 3. stale blockhash -> wallet never asked
{ let signCalls = 0; let thrown; try { await R.signSendConfirm({ connection: mkConn({ valid: false }), transaction: tx, signTransaction: async () => { signCalls++; return tx; } }); } catch (e) { thrown = e; }
  t.ok("expired blockhash: wallet is not asked to sign", signCalls === 0 && thrown?.stage === "prepare" && thrown.details.staleBlockhash === true); }
// 4. happy path: sign -> submit (records signature) -> confirm
{ const o = {}; const c = mkConn(o); const seen = []; const r = await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: async (x) => x, onSubmitted: (sig) => seen.push(sig), onStage: () => {} });
  t.ok("happy path confirms and records signature via hook", r.signature === "SIG" && seen[0] === "SIG" && o.sent === 1); }
// 5. method signAndSend is used only when explicitly chosen
{ let signCalls = 0, sendCalls = 0; await R.signSendConfirm({ connection: mkConn(), transaction: tx, method: "signAndSend", signTransaction: async () => { signCalls++; return tx; }, sendTransaction: async () => { sendCalls++; return "SIG"; } });
  t.ok("signAndSend: single sendTransaction request, no signTransaction", sendCalls === 1 && signCalls === 0); }
// 6. sign-and-send -32603 also stops
{ let sendCalls = 0; let thrown; try { await R.signSendConfirm({ connection: mkConn(), transaction: tx, method: "signAndSend", sendTransaction: async () => { sendCalls++; throw err32603; } }); } catch (e) { thrown = e; }
  t.ok("signAndSend -32603: one request, stops", sendCalls === 1 && thrown?.stage === "signing"); }
// 7. error classification text
{ const info = R.userMessage(new R.StageError("signing", "x", { submitted: false })); t.ok("signing failure message says nothing submitted", /Nothing was submitted/.test(info.outcome) && info.title === "Wallet signing failed"); }

// 8. Submission "Blockhash not found" after a successful signature (regression for the live failure)
{   const mk = (valid) => ({ isBlockhashValid: async () => ({ value: valid }), sendRawTransaction: async () => { throw new Error("failed: Transaction simulation failed: Blockhash not found."); } });
  const run = async (conn, signedTx) => { try { await R.signSendConfirm({ connection: conn, transaction: { recentBlockhash: "OLD", instructions: [1, 2, 3, 4], compileMessage() { return { recentBlockhash: "OLD" }; }, serialize: () => new Uint8Array(1) }, signTransaction: async () => signedTx }); } catch (e) { return e; } };
  const sameSigned = { recentBlockhash: "OLD", instructions: [1, 2, 3, 4, 5, 6], serialize: () => new Uint8Array(1) };
  // first isBlockhashValid call (pre-sign guard) must pass, later ones report expiry
  let n = 0; const expiring = { isBlockhashValid: async () => ({ value: n++ === 0 }), sendRawTransaction: mk(true).sendRawTransaction };
  let e = await run(expiring, sameSigned);
  t.ok("blockhash expired during wallet prompt: explained, nothing submitted", e?.stage === "submission" && e.details.submitted === false && /expired while the wallet prompt was open/.test(e.message));
  t.ok("records what the wallet did (instruction counts, same blockhash, expired)", e?.details.extra?.walletEffects?.signedInstructionCount === 6 && e.details.extra.walletEffects.builtInstructionCount === 4 && e.details.extra.walletEffects.blockhashChangedByWallet === false && e.details.extra.walletEffects.blockhashStillValid === false);
  e = await run(mk(true), { ...sameSigned, recentBlockhash: "NEW" });
  t.ok("wallet replaced the blockhash: reported as such", /replaced the transaction's blockhash/.test(e?.message) && e.details.extra.walletEffects.blockhashChangedByWallet === true);
  e = await run(mk(true), sameSigned);
  t.ok("blockhash still valid: original RPC message kept", /Blockhash not found/.test(e?.message) && e.details.extra.walletEffects.blockhashStillValid === true); }

// ---- withdrawal math ----
t.ok("25/50/75/100% of LP balance", [25, 50, 75, 100].map((p) => String(L.lpForPercent(1000n, p))).join() === "250,500,750,1000");
t.ok("percent rounds down on raw units", L.lpForPercent(999n, 50) === 499n);
t.ok("invalid percent -> 0", L.lpForPercent(1000n, 0) === 0n && L.lpForPercent(1000n, 101) === 0n && L.lpForPercent(1000n, 12.5) === 0n);
t.ok("large LP balance stays exact (BigInt)", L.lpForPercent(123456789012345678901234567890n, 100) === 123456789012345678901234567890n);
{ const e = L.estimateOutputs({ token: 1000, sol: 10 }, 250n, 1000n); t.ok("estimate uses share of reserves", e.token === 250 && e.sol === 2.5 && e.share === 0.25); }
t.ok("zero supply -> zero share, no NaN", L.estimateOutputs({ token: 5, sol: 5 }, 10n, 0n).token === 0);
t.ok("min output with 1% slippage", Math.abs(L.minOutput(100, 1) - 99) < 1e-9);
t.ok("min output rejects nonsense slippage", L.minOutput(100, -1) === 0 && L.minOutput(100, 100) === 0);
// Phantom's -32603 arrives wrapped one level down (WalletSignTransactionError.error.{code,message}).
{
  const wrapped = Object.assign(new Error("Unexpected error"), { name: "WalletSignTransactionError", error: { code: -32603, message: "Unexpected error" } });
  const viaCause = new R.StageError("signing", "Phantom failed", { submitted: false, cause: wrapped });
  t.ok("nested wallet error code -32603 is extracted (needed to show the retry options)", R.describeError(viaCause).walletErrorCode === -32603);
  t.ok("recorded wallet code wins when present", R.describeError(new R.StageError("signing", "x", { submitted: false, walletCode: -32603, cause: new Error("plain") })).walletErrorCode === -32603);
  t.ok("no wallet code -> null (not invented)", R.describeError(new R.StageError("signing", "x", { submitted: false, cause: new Error("plain") })).walletErrorCode === null);
}
process.exit(t.done("signing pipeline + withdrawal math") ? 1 : 0);
