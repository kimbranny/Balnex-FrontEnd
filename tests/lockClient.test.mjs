// MOCKED (real server code + in-memory store + fake Devnet + fake wallet whose signMessage is a real Ed25519 key; nothing is sent
// to a network). Client side of the signed lifecycle API: every lifecycle action is wired through signMessage, the wallet is only
// ever asked to sign authorisation MESSAGES, and declined signatures / expired challenges / rate limits / network failures leave
// the lock where it was (locked) without prompting again by themselves.
import crypto from "node:crypto";
import fs from "node:fs";
import { makeRunner, loadSrc, storage } from "./load.mjs";
import { BINDINGS, challengeMessage, createHandler, createMemoryStore, scopeOf, LIMITS, CHALLENGE_TTL_MS } from "../server/lifecycleLock.js";
import { encodeBase58 } from "../src/lib/poolEvidence.js";
const t = makeRunner();
const id = (c, n = 44) => c.repeat(n).slice(0, n).replace(/[0OIl]/g, "9");
const MINT = id("M"), POOL = id("P"), LP = id("L"), SIG_TOK = id("t", 88), SIG_POOL = id("p", 88), SIG_ADD = id("a", 88), SIG_REM = id("r", 88);
const mkWallet = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519"); return { address: encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")), sign: (u8) => Uint8Array.from(crypto.sign(null, Buffer.from(u8), privateKey)) }; };
const A = mkWallet(), B = mkWallet();
const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: A.address, solReserve: 5n, tokenReserve: 9n, mintSupply: 1000n, stateLpSupply: 1100n, lockedLp: 100n, hasLiquidity: true, drained: false, ...o });
const drained = () => facts({ mintSupply: 0n, stateLpSupply: 100n, hasLiquidity: false, drained: true });

const C = await loadSrc("lib/lifecycleClient.js");

function world(limits = LIMITS) {
  const w = { now: 9_000_000, pool: facts(), mints: new Set([MINT]), txs: new Map(), heights: { confirmed: 100, finalized: 100 }, lp: new Map(), signCalls: [], txSignCalls: 0, down: false, netDown: false, prompts: 0 };
  w.store = createMemoryStore({ now: () => w.now });
  w.chain = {
    pool: async () => w.pool, mintExists: async (m) => w.mints.has(m), txCheck: async (s) => w.txs.get(s) || { state: "notfound" },
    blockHeight: async (c = "confirmed") => w.heights[c], lpBalanceRaw: async (wal, m) => String(w.lp.get(`${wal}:${m}`) ?? "0"),
  };
  const handler = createHandler({ store: w.store, chain: w.chain, now: () => w.now, limits, logger: { error() {} } });
  w.fetchImpl = async (url, init) => {
    if (w.netDown) throw new TypeError("fetch failed");
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } };
    await handler({ method: "POST", headers: { origin: "https://x.app", host: "x.app", "content-type": "application/json", "x-vercel-forwarded-for": "198.51.100.5" }, body: JSON.parse(init.body) }, res);
    return { ok: res.status < 400, status: res.status, headers: { get: (k) => res.headers[k] ?? null }, json: async () => JSON.parse(res.text) };
  };
  w.opts = { fetchImpl: (u, i) => w.fetchImpl(u, i) };
  w.record = () => { const v = w.store.map.get("balnex:global-lifecycle-lock:v1:devnet"); return v ? JSON.parse(v) : null; };
  w.state = () => w.record()?.state || "UNLOCKED";
  // the fake wallet: signMessage is a real signature over the bytes it is handed; signTransaction must never be called
  w.signer = (who, { onSign } = {}) => ({ wallet: who.address, signMessage: async (bytes) => { w.prompts += 1; w.signCalls.push(new TextDecoder().decode(bytes)); if (onSign) await onSign(); return who.sign(bytes); }, signTransaction: () => { w.txSignCalls += 1; throw new Error("must never be called"); }, readBlockHeight: async () => w.heights.confirmed });
  return w;
}
const fresh = (w, who = A, o) => { C.resetLockAuthForTests(); storage.clear?.(); C.setLifecycleSigner(w.signer(who, o)); };

// ---- 1. the client and server agree on exactly what each action is bound to ----
t.ok("ACTION_FIELDS equals the server's BINDINGS for every action", JSON.stringify(Object.keys(C.ACTION_FIELDS).sort()) === JSON.stringify(Object.keys(BINDINGS).sort()) && Object.entries(BINDINGS).every(([a, b]) => JSON.stringify(C.ACTION_FIELDS[a]) === JSON.stringify(b)));
t.ok("every signed action the machine knows is a signed action here", C.isSignedAction("poolPending") && C.isSignedAction("removalVerified") && C.isSignedAction("adoptExisting") && !C.isSignedAction("reconcile") && !C.isSignedAction("status"));

// ---- 2. the challenge text is checked BEFORE the wallet is opened ----
{ const wallet = A.address, fields = { mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 };
  const good = challengeMessage({ cluster: "devnet", scope: scopeOf("poolPending", { wallet, ...fields }), nonce: "n".repeat(20), expires: 5 });
  t.ok("a correctly worded authorisation is accepted", C.challengeMatches(good, "poolPending", wallet, fields));
  t.ok("...a different action is not", !C.challengeMatches(good, "abandon", wallet, { mint: MINT }));
  t.ok("...a different wallet is not", !C.challengeMatches(good, "poolPending", B.address, fields));
  t.ok("...a different pool / signature / expiry height is not", !C.challengeMatches(good, "poolPending", wallet, { ...fields, poolId: id("Q") }) && !C.challengeMatches(good, "poolPending", wallet, { ...fields, signature: SIG_ADD }) && !C.challengeMatches(good, "poolPending", wallet, { ...fields, lastValidBlockHeight: 151 }));
  t.ok("...text that doesn't say it sends no transaction is not", !C.challengeMatches(good.replace("It sends no transaction and costs nothing.", ""), "poolPending", wallet, fields));
  t.ok("...arbitrary text (e.g. something to sign) is not", !C.challengeMatches("Transfer 5 SOL to X", "poolPending", wallet, fields) && !C.challengeMatches(null, "poolPending", wallet, fields) && !C.challengeMatches("x".repeat(5000), "poolPending", wallet, fields)); }
{ // a hostile or broken server that asks for the wrong text: the wallet is never opened
  let opened = 0; const lying = async (url, init) => { const b = JSON.parse(init.body); return { ok: true, status: 200, json: async () => (b.action === "challenge" ? { ok: true, nonce: "n".repeat(20), message: "Authorise a transfer of 5 SOL" } : { ok: true }) }; };
  const r = await C.signedLockRequest("abandon", { wallet: A.address, mint: MINT, signMessage: async () => { opened += 1; return new Uint8Array(64); } }, { fetchImpl: lying });
  t.ok("a server asking for the wrong text is refused and the wallet is never opened", r.reason === "challenge_mismatch" && opened === 0); }

// ---- 3. signMessage is the ONLY wallet call: the whole lifecycle through the queue, against the real server ----
{ const w = world(); fresh(w);
  const lock = await C.acquireGlobalLock(A.address, w.opts);
  t.ok("acquire is signed (message) and takes the lock", lock.ok && w.state() === "TOKEN_RESERVED" && w.record().wallet === A.address);
  const r1 = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK, lpMint: "ignored" }, w.opts);
  const r2 = await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  w.txs.set(SIG_POOL, { state: "finalized" });
  const r3 = await C.reportLock("poolRunning", { wallet: A.address, mint: MINT, poolId: POOL, lpMint: LP }, w.opts);
  const r4 = await C.reportLock("addPending", { wallet: A.address, mint: MINT, signature: SIG_ADD, lastValidBlockHeight: 160 }, w.opts);
  w.txs.set(SIG_ADD, { state: "confirmed" }); await C.reportLock("reconcile", {}, w.opts);
  const r5 = await C.reportLock("removalPending", { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 170 }, w.opts);
  t.ok("tokenCreated / poolPending / poolRunning / addPending / removalPending are all accepted when signed", [r1, r2, r3, r4, r5].every((r) => r.ok) && w.state() === "REMOVAL_PENDING", JSON.stringify([r1, r2, r3, r4, r5]));
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = drained();
  const r6 = await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM }, w.opts);
  t.ok("removalVerified (finalized, pool drained) is accepted and RESOLVES", r6.ok && w.state() === "RESOLVED");
  t.ok("the wallet was asked to sign one message per signed action, and never a transaction", w.prompts === 7 && w.txSignCalls === 0 && w.signCalls.every((m) => m.startsWith("BALNEX launch lock: authorise ") && /sends no transaction/.test(m)));
  t.ok("the queue is empty afterwards", C.getLockAuthView().waiting.length === 0); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  const r = await C.reportLock("abandon", { wallet: A.address, mint: MINT }, w.opts);
  t.ok("abandon is signed and accepted", r.ok && w.state() === "RESOLVED"); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  const rel = await C.releaseReservation({ ...w.opts });
  t.ok("releasing an empty reservation is signed and accepted", rel.ok && w.state() === "UNLOCKED" && w.prompts === 2); }
{ const w = world(); fresh(w); const before = w.prompts; const r = await C.reportLock("reconcile", {}, w.opts);
  t.ok("reconcile is unsigned: no wallet prompt", w.prompts === before && r.reason === "nothing_to_reconcile"); }

// ---- 4. rejected signature: nothing is sent, nothing re-prompts, the person authorises with a tap ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  C.setLifecycleSigner({ ...w.signer(A), signMessage: async () => { w.prompts += 1; throw new Error("User rejected the request"); }, readBlockHeight: async () => 100 });
  const before = JSON.stringify(w.record());
  const r = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  t.ok("a rejected signature is reported, changes nothing on the server, and stays queued", r.ok === false && r.reason === "signature_declined" && JSON.stringify(w.record()) === before && C.getLockAuthView().waiting.length === 1);
  const prompts = w.prompts; const r2 = await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  t.ok("after a decline NOTHING prompts again by itself (no popup spam)", r2.queued === true && w.prompts === prompts && C.getLockAuthView().waiting.length === 2 && /declined the signature/.test(C.getLockAuthView().blocked.message));
  t.ok("the lock is still held (never unlocked by a decline)", w.state() === "TOKEN_RESERVED");
  C.setLifecycleSigner(w.signer(A)); w.prompts = 0; w.txs.set(SIG_POOL, { state: "finalized" });
  await C.authoriseWaiting(w.opts);
  t.ok("'Authorise now' (a user gesture) replays the waiting updates in order", C.getLockAuthView().waiting.length === 0 && w.state() === "POOL_PENDING" && w.prompts === 2, `${w.state()} ${w.prompts}`); }
{ const w = world(); fresh(w); C.setLifecycleSigner({ wallet: A.address, signMessage: null });
  const r = await C.acquireGlobalLock(A.address, w.opts);
  t.ok("a wallet without signMessage can't take the lock (fails closed, nothing created)", !r.ok && r.reason === "wallet_cannot_sign" && w.state() === "UNLOCKED" && /can't sign messages/.test(r.message)); }
{ const w = world(); fresh(w); const r = await C.acquireGlobalLock(A.address, { ...w.opts, signMessage: async () => { throw new Error("User rejected"); } });
  t.ok("declining the signature at 'Create' starts nothing and says so", !r.ok && r.reason === "signature_declined" && /declined the signature/.test(r.message) && w.state() === "UNLOCKED"); }
{ const w = world(); fresh(w); const r = await C.acquireGlobalLock(A.address, { ...w.opts, signMessage: async () => new Uint8Array(10) });
  t.ok("a wallet answer that isn't a 64-byte signature is refused", !r.ok && w.state() === "UNLOCKED"); }

// ---- 5. network failure ----
{ const w = world(); fresh(w); w.netDown = true;
  const r = await C.acquireGlobalLock(A.address, w.opts);
  t.ok("network down at acquire: fails closed, no prompt, nothing started", !r.ok && r.reason === "unavailable" && /Nothing was created/.test(r.message) && w.prompts === 0);
  w.netDown = false; await C.acquireGlobalLock(A.address, w.opts); w.netDown = true;
  const rep = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  t.ok("network down on a report: stays queued, lock untouched", rep.ok === false && rep.reason === "unavailable" && C.getLockAuthView().waiting.length === 1 && w.state() === "TOKEN_RESERVED");
  w.netDown = false; await C.authoriseWaiting(w.opts);
  t.ok("once the network is back, the waiting update goes through", w.state() === "TOKEN_CREATED" && C.getLockAuthView().waiting.length === 0); }
{ const w = world(); fresh(w); const r = await C.acquireGlobalLock(A.address, { fetchImpl: async () => ({ ok: false, status: 502, headers: { get: () => null }, json: async () => { throw new Error("html"); } }) });
  t.ok("an unreadable 502 fails closed", !r.ok && r.reason === "unavailable"); }

// ---- 6. expired challenge ----
{ const w = world(); fresh(w, A, { onSign: async () => { w.now += CHALLENGE_TTL_MS + 1000; } });
  const r = await C.acquireGlobalLock(A.address, w.opts);
  t.ok("a challenge that expired while the wallet was open is refused (nothing changes) with a clear message", !r.ok && r.reason === "challenge_invalid" && /expired or was already used/.test(r.message) && w.state() === "UNLOCKED"); }
{ const w = world(); let slow = false; fresh(w, A, { onSign: async () => { if (slow) w.now += CHALLENGE_TTL_MS + 1000; } }); await C.acquireGlobalLock(A.address, w.opts);
  slow = true; const r = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  t.ok("an expired challenge on a report keeps it queued and the lock locked", r.reason === "challenge_invalid" && C.getLockAuthView().waiting.length === 1 && w.state() === "TOKEN_RESERVED");
  slow = false; await C.authoriseWaiting(w.opts); t.ok("...and a fresh authorisation then succeeds", w.state() === "TOKEN_CREATED"); }

// ---- 7. rate limits ----
{ const tiny = { ...LIMITS, challenge: { limit: 2, windowSec: 600, global: 100 } }; const w = world(tiny); fresh(w);
  await C.acquireGlobalLock(A.address, w.opts); // 1 challenge
  const a = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts); // 2
  const b = await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts); // 3 -> limited
  t.ok("the 429 is understood: reason rate_limited with a Retry-After", a.ok && b.ok === false && b.reason === "rate_limited" && C.getLockAuthView().blocked.until > 0);
  t.ok("the message says how long to wait", /Wait about \d+ seconds/.test(C.getLockAuthView().blocked.message));
  const calls = w.prompts; const c = await C.reportLock("abandon", { wallet: A.address, mint: MINT }, w.opts);
  t.ok("while limited, nothing else is sent and no prompt opens", c.queued === true && w.prompts === calls);
}
{ const r = await C.signedLockRequest("abandon", { wallet: A.address, mint: MINT, signMessage: async () => new Uint8Array(64) }, { fetchImpl: async () => ({ ok: false, status: 429, headers: { get: (k) => (k === "Retry-After" ? "42" : null) }, json: async () => ({ error: { code: "rate_limited" } }) }) });
  t.ok("Retry-After is passed through", r.reason === "rate_limited" && r.retryAfterSec === 42 && /42 seconds/.test(C.lockMessage(r))); }

// ---- 8. pending records need an expiry height ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  w.heights.confirmed = 500; w.heights.finalized = 480;
  const r = await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: null }, w.opts);
  const est = w.record().pending?.lastValidBlockHeight;
  t.ok("when the transaction carried no expiry the client uses (current height + 150): never lower than the real one", r.ok && est === 650 && est >= 500 + 0, String(est)); }
{ const w = world(); fresh(w); C.setLifecycleSigner({ ...w.signer(A), readBlockHeight: async () => { throw new Error("rpc"); } }); await C.acquireGlobalLock(A.address, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  const r = await C.reportLock("removalPending", { wallet: A.address, mint: MINT, signature: SIG_REM }, w.opts);
  t.ok("no expiry and no height reading -> nothing is sent, the person is told", r.reason === "missing_expiry" && C.getLockAuthView().issues.length === 1 && /expiry height/.test(C.getLockAuthView().issues[0].message) && w.state() === "TOKEN_CREATED"); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  const r = await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  t.ok("an exact expiry height is sent unchanged", r.ok && w.record().pending.lastValidBlockHeight === 150); }

// ---- 9. other safety ----
{ const w = world(); fresh(w, B); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  t.ok("an update belonging to another wallet is never signed with this wallet", w.prompts === 0 && C.getLockAuthView().waiting.length === 1); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts);
  const r = await C.reportLock("removalPending", { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150 }, w.opts);
  t.ok("a refusal by the server (wrong state) is terminal: dropped, shown once, lock left as it was", r.ok === false && C.getLockAuthView().waiting.length === 0 && C.getLockAuthView().issues.length === 1 && w.state() === "TOKEN_CREATED");
  C.dismissLockIssues(); t.ok("the notice can be dismissed", C.getLockAuthView().issues.length === 0); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  await Promise.all([C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts), C.reportLock("tokenCreated", { wallet: A.address, mint: MINT }, w.opts)]);
  t.ok("duplicate reports collapse and never overlap prompts", w.state() === "TOKEN_CREATED" && w.prompts <= 3 && C.getLockAuthView().waiting.length === 0); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  C.setLifecycleSigner({ ...w.signer(A), signMessage: async () => { throw new Error("User rejected"); } });
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  const stored = storage.get("balnex:lock-auth-queue:v1:devnet") || "";
  t.ok("the saved waiting queue holds only public ids (no nonce, signature of a message, message text or key)", stored.includes(MINT) && !/nonce|proofSignature|BALNEX launch lock|secret|private/i.test(stored)); }
{ t.ok("Mainnet is never locked or signed", C.lockEnforced("mainnet") === false); }

// ---- 10. wiring: where the integration sits (source checks) ----
{ const read = (f) => fs.readFileSync(f, "utf8");
  const client = read("src/lib/lifecycleClient.js"), app = read("src/App.jsx"), launch = read("src/lib/launch.js"), pools = read("src/lib/pools.js"), rem = read("src/lib/removeLiquidity.js"), add = read("src/lib/addLiquidity.js"), notice = read("src/components/LockAuthNotice.jsx");
  t.ok("the client never asks a wallet to sign a transaction", !/signTransaction|signAllTransactions|sendTransaction/.test(client + notice));
  t.ok("signMessage is only used for the lock's authorisation text", (client.match(/signMessage\(/g) || []).length === 1 && /challengeMatches\(challenge\.message/.test(client));
  t.ok("transaction building / running code does not know about the lock", !/lifecycleClient|reportLock|signMessage/.test(read("src/lib/txRunner.js") + read("src/lib/raydium.js") + read("src/lib/computeBudget.js")));
  t.ok("App registers the wallet's signMessage and shows the notice", /setLifecycleSigner\(/.test(app) && /signMessage/.test(app) && /<LockAuthNotice \/>/.test(app));
  t.ok("pool pending, removal pending and add pending all report an expiry height", /reportLock\("poolPending"[^)]*lastValidBlockHeight/.test(pools) && /reportLock\("removalPending"[^)]*lastValidBlockHeight/.test(rem) && /reportLock\("addPending"[^)]*lastValidBlockHeight/.test(add));
  t.ok("the removal record keeps the SIGNED transaction's own expiry height", /lastValidBlockHeight: transaction\?\.lastValidBlockHeight/.test(rem) && /lastValidBlockHeight: Number\.isSafeInteger/.test(rem));
  t.ok("removalVerified forwards the expiry without storing it in the launch record", /const \{ lastValidBlockHeight, \.\.\.recordExtra \} = extra/.test(launch));
  t.ok("reports are made from record persistence (after the signature is known), not before signing", /savePoolRecordDurably/.test(pools) && /saveRemoveAttempt/.test(rem) && /saveAddAttempt/.test(add)); }

// ---- 11. the recording code itself (stubbed lock, real record builders) ----
{ globalThis.__lockReports = [];
  const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "").replace("${CLUSTER}", "devnet");
  const M = await loadSrc("lib/removeLiquidity.js", tokenSrc); const Ad = await loadSrc("lib/addLiquidity.js", tokenSrc);
  const plan = { burnRaw: 1n, estARaw: 1n, estBRaw: 1n, minARaw: 1n, minBRaw: 1n };
  const rem = M.buildRemoveAttempt({ wallet: A.address, poolId: POOL, mint: MINT, lpMint: LP, lpAccount: "ATA", signature: SIG_REM, blockhash: "BH", lastValidBlockHeight: 777, plan, lpBefore: 5n, slippage: 1 });
  M.saveRemoveAttempt(rem);
  const [action, f] = globalThis.__lockReports.at(-1);
  t.ok("a removal attempt records its expiry height and reports removalPending with it", rem.lastValidBlockHeight === 777 && action === "removalPending" && f.lastValidBlockHeight === 777 && f.signature === SIG_REM && f.mint === MINT);
  const noLvh = M.buildRemoveAttempt({ wallet: A.address, poolId: POOL, mint: MINT, lpMint: LP, lpAccount: "ATA", signature: SIG_REM, plan, lpBefore: 5n, slippage: 1 });
  t.ok("a missing/invalid height is recorded as null (never 0 or NaN)", noLvh.lastValidBlockHeight === null && M.buildRemoveAttempt({ wallet: A.address, poolId: POOL, lpMint: LP, signature: SIG_REM, lastValidBlockHeight: "12", plan, lpBefore: 5n, slippage: 1 }).lastValidBlockHeight === null);
  const add = Ad.buildAddAttempt({ wallet: A.address, poolId: POOL, mint: MINT, lpMint: LP, signature: SIG_ADD, blockhash: "BH", lastValidBlockHeight: 888, plan: { ...plan, inputRaw: 1n }, lpBefore: 5n, slippage: 1 });
  Ad.saveAddAttempt(add);
  const [a2, f2] = globalThis.__lockReports.at(-1);
  t.ok("an add-liquidity attempt reports addPending with mint, signature and expiry", a2 === "addPending" && f2.mint === MINT && f2.signature === SIG_ADD && f2.lastValidBlockHeight === 888);
  const before = globalThis.__lockReports.length; Ad.saveAddAttempt({ ...add, mint: null });
  t.ok("an add attempt with no known mint reports nothing (the server needs the mint)", globalThis.__lockReports.length === before); }

process.exit(t.done("lockClient (MOCKED)") ? 1 : 0);
