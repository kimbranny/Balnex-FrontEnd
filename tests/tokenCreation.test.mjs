// Token-creation reliability. EVERYTHING HERE IS MOCKED: fake connections, fake wallet, fake
// transactions, in-memory storage. The real shared runner (lib/txRunner.js) is exercised, but no
// RPC, wallet or chain is involved, so none of this proves on-chain behaviour.
import { loadSrc, makeRunner, storage } from "./load.mjs";

const runnerPrelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", runnerPrelude);
const T = await loadSrc("lib/tokenCreation.js");
const t = makeRunner();

const W = new Uint8Array(32).fill(7);
const WALLET = T.base58Encode(W);
const OTHER_WALLET = T.base58Encode(new Uint8Array(32).fill(9));
const PROG = "TokenProg";
const fields = (o = {}) => ({ wallet: WALLET, mint: "MINT1", tokenAccount: "ATA1", name: "Tok", symbol: "TK", supply: "1000", decimals: 9, mintRevoked: true, freezeRevoked: true, metadataAttached: true, updateRevoked: false, ...o });
const RAW = 1000n * 10n ** 9n;
const mintData = ({ decimals = 9, supply = RAW, mintAuth = null, freezeAuth = null, init = 1 } = {}) => {
  const d = new Uint8Array(82); const v = new DataView(d.buffer);
  if (mintAuth) { v.setUint32(0, 1, true); d.set(mintAuth, 4); }
  v.setBigUint64(36, supply, true); d[44] = decimals; d[45] = init;
  if (freezeAuth) { v.setUint32(46, 1, true); d.set(freezeAuth, 50); }
  return d;
};
const goodMint = () => ({ owner: { toBase58: () => PROG }, data: mintData() });
const SIGBYTES = new Uint8Array(64).fill(3);
const SIG_B58 = T.base58Encode(SIGBYTES);

// fake legacy transaction + wallet
const tx = { compileMessage: () => ({ recentBlockhash: "BH1" }) };
const signedTx = { signature: SIGBYTES, serialize: () => new Uint8Array(1) };
const signOk = async () => signedTx;

const conn = (o = {}) => ({
  isBlockhashValid: async () => ({ value: o.blockhashValid ?? true }),
  sendRawTransaction: async () => { o.sent = (o.sent || 0) + 1; o.atSend = T.getAttempts(WALLET)[0] || null; if (o.sendThrows) throw o.sendThrows; return "SIG"; },
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); return { value: [o.status === undefined ? { confirmationStatus: "confirmed" } : o.status] }; },
  getAccountInfo: async () => {
    if (o.accountHangs) return new Promise(() => {});
    if (o.accountThrows) throw new Error("rpc down");
    return o.account === undefined ? goodMint() : o.account;
  },
});
const run = (c, o = {}) => T.submitAndVerifyToken({
  connection: c, transaction: tx, signTransaction: o.sign || signOk, signSendConfirm: o.runner || R.signSendConfirm,
  attemptFields: o.fields || fields(), blockhash: "BH1", programId: PROG, timeoutMs: o.timeoutMs ?? 200,
});
const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };
const reset = () => storage.clear();

// ---- helpers ----
t.ok("base58: 32 zero bytes is the system program id", T.base58Encode(new Uint8Array(32)) === "11111111111111111111111111111111");
t.ok("base58: known vector 'hello world'", T.base58Encode(new TextEncoder().encode("hello world")) === "StV1DL6CwTryKyV");
t.ok("base58: leading zeros kept", T.base58Encode(new Uint8Array([0, 0, 0, 1])) === "1112");

// ---- mint verification ----
const ver = (data, over = {}) => T.verifyMintOnChain(conn({ account: data === null ? null : { owner: { toBase58: () => over.owner || PROG }, data } }), { mint: "M", programId: PROG, decimals: 9, supplyRaw: RAW, mintAuthority: null, freezeAuthority: null, ...over.expected }, { timeoutMs: 100 });
t.ok("mint verification success", (await ver(mintData())).state === "ok");
t.ok("mint missing", (await ver(null)).state === "missing");
t.ok("decimals mismatch", (await ver(mintData({ decimals: 6 }))).problems?.some((p) => /Decimals/.test(p)));
t.ok("supply mismatch", (await ver(mintData({ supply: RAW + 1n }))).problems?.some((p) => /Supply/.test(p)));
t.ok("mint authority still set when revoke requested", (await ver(mintData({ mintAuth: W }))).problems?.some((p) => /Mint authority/.test(p)));
t.ok("freeze authority still set when revoke requested", (await ver(mintData({ freezeAuth: W }))).problems?.some((p) => /Freeze authority/.test(p)));
t.ok("retained authorities must be the wallet", (await ver(mintData({ mintAuth: W, freezeAuth: W }), { expected: { mintAuthority: WALLET, freezeAuthority: WALLET } })).state === "ok");
t.ok("retained authority held by someone else is a mismatch", (await ver(mintData({ mintAuth: new Uint8Array(32).fill(1) }), { expected: { mintAuthority: WALLET } })).state === "mismatch");
t.ok("wrong owner program is a mismatch", (await ver(mintData(), { owner: "Other" })).state === "mismatch");
t.ok("uninitialized mint is a mismatch", (await ver(mintData({ init: 0 }))).state === "mismatch");
{ const e = await fails(T.verifyMintOnChain(conn({ accountHangs: true }), { mint: "M", programId: PROG, decimals: 9, supplyRaw: RAW }, { timeoutMs: 30 }));
  t.ok("RPC verification timeout throws (never a verdict)", e?.isTimeout === true); }

// ---- 1. success ----
reset();
{ const o = {}; const r = await run(conn(o));
  const a = T.getAttempts(WALLET)[0];
  t.ok("success: resolves with the signature", r.signature === "SIG" && o.sent === 1);
  t.ok("success: attempt ends verified and stays in storage with the signature", a.status === "verified" && a.signature === "SIG");
  t.ok("success: nothing left to show or block", T.getUnresolvedAttempt(WALLET) === null && T.getAttemptToShow(WALLET) === null); }

// ---- 2. Phantom rejection ----
reset();
{ const o = {}; const e = await fails(run(conn(o), { sign: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }));
  t.ok("Phantom rejection: classified as rejected, nothing sent, no record", e?.kind === "rejected" && !o.sent && T.getAttempts(WALLET).length === 0);
  t.ok("Phantom rejection: message says nothing was sent", /Nothing was sent/.test(e?.message || "")); }

// ---- 3. failure before submission ----
reset();
{ let asked = 0; const o = {}; const e = await fails(run(conn({ ...o, blockhashValid: false }), { sign: async () => { asked++; return signedTx; } }));
  t.ok("stale blockhash: wallet not asked, nothing recorded, definite 'nothing sent'", e?.kind === "rpc_before_submission" && asked === 0 && T.getAttempts(WALLET).length === 0); }
{ const o = { sendThrows: Object.assign(new Error("Simulation failed"), { name: "SendTransactionError", logs: ["Program log: boom"] }) };
  const e = await fails(run(conn(o)));
  t.ok("RPC rejection (preflight): definite, record removed", e?.kind === "rpc_before_submission" && T.getAttempts(WALLET).length === 0);
  t.ok("…but the record existed BEFORE the broadcast, with the signature", o.atSend?.signature === SIG_B58 && o.atSend?.status === "submitted"); }

// ---- 4. uncertain submission ----
reset();
{ const o = { sendThrows: new TypeError("fetch failed"), status: null }; const e = await fails(run(conn(o)));
  const a = T.getAttempts(WALLET)[0];
  t.ok("RPC error during send: classified UNCERTAIN, not a definite failure", e?.kind === "submission_uncertain" && /may or may not/.test(e.message));
  t.ok("signature preserved from the signed transaction", a?.signature === SIG_B58 && a.status === "submitted");
  t.ok("it blocks a new creation (duplicate protection)", T.getUnresolvedAttempt(WALLET)?.mint === "MINT1"); }
t.ok("duplicate protection is per wallet", T.getUnresolvedAttempt(OTHER_WALLET) === null);

// ---- 5. failure after submission ----
reset();
{ const o = { status: { err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: "confirmed" } }; const e = await fails(run(conn(o)));
  const a = T.getAttempts(WALLET)[0];
  t.ok("failed on-chain: classified failed_onchain", e?.kind === "failed_onchain" && /failed on-chain/i.test(e.message));
  t.ok("failed on-chain: record kept as failed with signature, retry allowed", a.status === "failed" && a.signature === "SIG" && T.getUnresolvedAttempt(WALLET) === null);
  t.ok("failed record still shown until dismissed", T.getAttemptToShow(WALLET)?.status === "failed"); }

// ---- 6/7. confirmation timeout and RPC timeout after possible submission (constructed runner errors) ----
const throwingRunner = (stage, message, details) => async ({ onSubmitted }) => { onSubmitted("SIGX", "BH1"); throw new R.StageError(stage, message, details); };
reset();
{ const e = await fails(run(conn({ status: null }), { runner: throwingRunner("confirmation", "The network hasn't confirmed the transaction yet.", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  t.ok("confirmation timeout: uncertain, not failed", e?.kind === "confirmation_timeout" && /may still land/.test(e.message));
  const a = T.getAttempts(WALLET)[0];
  t.ok("confirmation timeout: signature + recovery status preserved", a.signature === "SIGX" && a.status === "submitted" && T.getUnresolvedAttempt(WALLET) !== null); }
reset();
{ const e = await fails(run(conn({ statusThrows: true }), { runner: throwingRunner("confirmation", "Couldn't check the transaction status: rpc down", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  t.ok("RPC timeout after possible submission: uncertain, record kept as submitted", e?.kind === "confirmation_timeout" && T.getAttempts(WALLET)[0].status === "submitted"); }

// ---- 8. expiry ----
reset();
{ const e = await fails(run(conn({ status: null, blockhashValid: false, account: null }), { runner: throwingRunner("confirmation", "The transaction expired before the network confirmed it.", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  t.ok("expired (blockhash dead, no tx, no mint): settled as expired, retry allowed", e?.kind === "expired" && T.getAttempts(WALLET)[0].status === "expired" && T.getUnresolvedAttempt(WALLET) === null); }
reset();
{ await fails(run(conn({ status: null, blockhashValid: false }), { runner: throwingRunner("confirmation", "The transaction expired before the network confirmed it.", { submitted: true, signature: "SIGX", landed: "unknown" }) }));
  t.ok("expired blockhash but the mint EXISTS: verified instead of guessed as expired", T.getAttempts(WALLET)[0].status === "verified"); }

// ---- mint verification inside the flow ----
reset();
{ const e = await fails(run(conn({ account: { owner: { toBase58: () => PROG }, data: mintData({ decimals: 6 }) } })));
  t.ok("verification failure: not shown as success, status mismatch", e?.kind === "mismatch" && T.getAttempts(WALLET)[0].status === "mismatch" && T.getUnresolvedAttempt(WALLET) === null); }
reset();
{ const e = await fails(run(conn({ accountHangs: true }), { timeoutMs: 30 }));
  t.ok("RPC verification timeout: unverified recovery state, not success or failure", e?.kind === "unverified" && T.getAttempts(WALLET)[0].status === "confirmed");
  t.ok("…and it still blocks a new creation", T.getUnresolvedAttempt(WALLET)?.status === "confirmed"); }
reset();
{ const e = await fails(run(conn({ account: null })));
  t.ok("confirmed but mint not visible yet: unverified, not failure", e?.kind === "unverified" && T.getAttempts(WALLET)[0].status === "confirmed"); }

// ---- recheck (pending transaction recovery) ----
const saved = (o = {}) => ({ ...T.buildAttempt({ ...fields(), signature: "SIGR", blockhash: "BH1" }), ...o });
{ const r = await T.resolveAttempt(conn({ status: { confirmationStatus: "finalized" } }), saved(), { programId: PROG, timeoutMs: 100 });
  t.ok("recheck: landed + mint verified -> verified", r.status === "verified"); }
{ const r = await T.resolveAttempt(conn({ status: { confirmationStatus: "confirmed" }, accountThrows: true }), saved(), { programId: PROG, timeoutMs: 100 });
  t.ok("recheck: landed but verification RPC fails -> confirmed (unverified), not failed", r.status === "confirmed"); }
{ const r = await T.resolveAttempt(conn({ status: { err: "x" } }), saved(), { programId: PROG });
  t.ok("recheck: on-chain error -> failed", r.status === "failed"); }
{ const r = await T.resolveAttempt(conn({ status: { confirmationStatus: "processed" } }), saved(), { programId: PROG });
  t.ok("recheck: processed only -> still submitted", r.status === "submitted"); }
{ const r = await T.resolveAttempt(conn({ status: null, blockhashValid: true }), saved(), { programId: PROG });
  t.ok("recheck: not found, blockhash still valid -> submitted (may still land)", r.status === "submitted"); }
{ const r = await T.resolveAttempt({ ...conn({ status: null }), isBlockhashValid: async () => { throw new Error("down"); } }, saved(), { programId: PROG });
  t.ok("recheck: blockhash lookup fails -> submitted, never expired", r.status === "submitted"); }
{ const e = await fails(T.resolveAttempt(conn({ statusThrows: true }), saved(), { programId: PROG }));
  t.ok("recheck: status lookup error propagates (never concluded as failed)", e?.message === "rpc down"); }
{ const r = await T.resolveAttempt(conn(), saved({ signature: null }), { programId: PROG });
  t.ok("recheck: attempt without a signature can't be auto-checked", r.status === "submitted" && /No transaction signature/.test(r.message)); }

// ---- duplicate-submission rules ----
reset();
for (const [status, blocks] of [["submitted", true], ["confirmed", true], ["verified", false], ["failed", false], ["expired", false], ["mismatch", false]]) {
  T.saveAttempt(saved({ status }));
  t.ok(`status "${status}" ${blocks ? "blocks" : "does not block"} a new creation`, (T.getUnresolvedAttempt(WALLET) !== null) === blocks);
}

// ---- backward compatibility ----
reset();
storage.set("balnex:tokens:v1", JSON.stringify({ OLD: { mint: "OLD", name: "Old", symbol: "OLD", decimals: 9, supply: "1" } }));
storage.set("balnex:launches:v1:devnet", JSON.stringify([{ wallet: WALLET, mint: "OLD", cluster: "devnet", status: "launch_pending", createdAt: 1 }]));
const before = { tokens: storage.get("balnex:tokens:v1"), launches: storage.get("balnex:launches:v1:devnet") };
t.ok("no attempts stored yet: nothing to show or block", T.getAttempts(WALLET).length === 0 && T.getUnresolvedAttempt(WALLET) === null);
await run(conn());
t.ok("existing saved tokens and launches are untouched by the new records", storage.get("balnex:tokens:v1") === before.tokens && storage.get("balnex:launches:v1:devnet") === before.launches);
storage.set("balnex:token-attempts:v1:devnet", "{not json");
t.ok("corrupt attempt storage doesn't throw", T.getAttempts(WALLET).length === 0);
storage.set("balnex:token-attempts:v1:devnet", JSON.stringify([{ wallet: WALLET, mint: "X", cluster: "mainnet", status: "submitted" }, null, { nope: 1 }]));
t.ok("attempts from another cluster and malformed entries are ignored", T.getAttempts(WALLET).length === 0);

// ---- classification ----
const se = (stage, message, details) => new R.StageError(stage, message, details);
t.ok("classify: unknown outcome is not a definitive failure", T.classifyCreateError(new Error("weird")).submittedUnknown === true);
t.ok("classify: signing failure (not reject) = nothing sent", (() => { const c = T.classifyCreateError(se("signing", "Phantom returned its internal error", { submitted: false, cause: Object.assign(new Error("Unexpected error"), { code: -32603 }) })); return c.kind === "signing_failed" && c.submittedUnknown === false; })());
t.ok("classify: SolanaJSONRPCError -32002 is a definite RPC rejection", T.classifyCreateError(se("submission", "x", { submitted: false, cause: Object.assign(new Error("s"), { name: "SolanaJSONRPCError", code: -32002 }) })).kind === "rpc_before_submission");

t.ok("attempt records keep the metadata URI for recovery (empty when none)", T.buildAttempt({ ...fields(), metadataUri: "https://ipfs.io/ipfs/Qm" }).metadataUri === "https://ipfs.io/ipfs/Qm" && T.buildAttempt(fields()).metadataUri === "");
process.exit(t.done("token creation (all mocked)") ? 1 : 0);
