// MOCKED (real server code + in-memory store + fake Devnet + fake wallet; nothing is sent anywhere, no transaction is signed,
// simulated or broadcast). Reliability of the client's lock-update queue: finalization waits, interrupted withdrawals, storage
// fallback, no prompts during transactions, ordering, duplicate processing across tabs, record-before-report.
import fs from "node:fs";
import { makeRunner, loadSrc, storage } from "./load.mjs";
import { beginTxActivity, isTxActive, onTxIdle, MAX_HOLD_MS } from "../src/lib/txActivity.js";
import { A, B, MINT, MINT2, POOL, LP, SIG_TOK, SIG_POOL, SIG_ADD, SIG_REM, sleep, world, drained, facts } from "./lockWorld.mjs";
const t = makeRunner();
const QUEUE = "balnex:lock-auth-queue:v1:devnet", LEASE = "balnex:lock-auth-lease:v1:devnet", REMOVES = "balnex:liquidity-removes:v1:devnet";

const load = async () => { const C = await loadSrc("lib/lifecycleClient.js"); Object.assign(C.lockAuthConfig, { finalizeRetryMs: 30, idleDelayMs: 25, leaseConfirmMs: 0, leaseTtlMs: 120000 }); return C; };
const C = await load();
const fresh = (w, who = A, o, c = C) => { c.resetLockAuthForTests(); storage.clear(); c.setLifecycleSigner(w.signer(who, o)); };
const queueOf = () => JSON.parse(storage.get(QUEUE) || "[]");
async function upToRemovalPending(w, { recordRemoval = true } = {}) {
  await C.acquireGlobalLock(A.address, w.opts);
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  w.txs.set(SIG_POOL, { state: "finalized" });
  await C.reportLock("poolRunning", { wallet: A.address, mint: MINT, poolId: POOL }, w.opts);
  if (recordRemoval) await C.reportLock("removalPending", { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 170 }, w.opts);
}

// ---- 1. confirmed-but-not-finalized is a WAIT, never a refusal ----
{ const w = world(); fresh(w); await upToRemovalPending(w); const before = w.prompts;
  w.txs.set(SIG_REM, { state: "confirmed", touchesPool: true }); w.pool = drained();
  const r = await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM }, w.opts);
  const v = C.getLockAuthView();
  t.ok("not finalized yet: kept as waiting, no refusal notice, no wallet prompt", r.queued === true && r.reason === "awaiting_finalization" && v.issues.length === 0 && v.waiting.length === 1 && v.waiting[0].finalizing && w.prompts === before && w.state() === "REMOVAL_PENDING");
  t.ok("the evidence is kept in the saved queue", queueOf().length === 1 && queueOf()[0].fields.signature === SIG_REM);
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); await sleep(250);
  t.ok("once finalized the server settles it by itself (unsigned reconcile): RESOLVED, queue empty, STILL no extra prompt", w.state() === "RESOLVED" && C.getLockAuthView().waiting.length === 0 && queueOf().length === 0 && w.prompts === before); }
{ const w = world(); fresh(w, A, { noFinalityCheck: true }); await upToRemovalPending(w); const before = w.prompts;
  w.txs.set(SIG_REM, { state: "confirmed", touchesPool: true }); w.pool = drained();
  const r = await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM }, w.opts);
  t.ok("when the SERVER says awaiting_finalization it is also a wait (not dropped, no issue)", r.reason === "awaiting_finalization" && C.getLockAuthView().issues.length === 0 && queueOf().length === 1 && w.state() === "REMOVAL_PENDING");
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); await sleep(250);
  t.ok("...and it completes once finalized", w.state() === "RESOLVED" && queueOf().length === 0 && w.prompts === before + 1, `${w.state()} ${w.prompts - before}`); }
{ const w = world(); fresh(w); await upToRemovalPending(w, { recordRemoval: false }); const before = w.prompts; // the withdrawal was never recorded as pending on the server
  w.txs.set(SIG_REM, { state: "confirmed", touchesPool: true }); w.pool = drained();
  await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 170 }, w.opts);
  t.ok("a withdrawal the server never saw also waits without a prompt", w.prompts === before && w.state() === "POOL_RUNNING" && queueOf().length === 1);
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); await sleep(300);
  t.ok("...then the signed update runs once (one prompt) and RESOLVES", w.state() === "RESOLVED" && w.prompts === before + 1 && queueOf().length === 0, `${w.state()} ${w.prompts - before}`); }

// ---- 2. interrupted withdrawals: page closed / reloaded mid-way, nothing is lost ----
{ const w = world(); fresh(w); await upToRemovalPending(w);
  storage.set(REMOVES, JSON.stringify([{ wallet: A.address, poolId: POOL, mint: MINT, signature: SIG_REM, status: "submitted", cluster: "devnet" }]));
  const evidence = storage.get(REMOVES);
  w.txs.set(SIG_REM, { state: "confirmed", touchesPool: true }); w.pool = drained();
  await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM }, w.opts);
  C.resetLockAuthForTests({ keepStorage: true, opts: w.opts }); // the page is reloaded: memory gone, saved queue stays
  t.ok("after a reload the waiting update is still saved", queueOf().length === 1);
  C.setLifecycleSigner(w.signer(A));
  t.ok("the local removal record is untouched by the queue", storage.get(REMOVES) === evidence);
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); await sleep(300);
  t.ok("after the reload the finalized withdrawal still resolves the lock", w.state() === "RESOLVED" && queueOf().length === 0 && storage.get(REMOVES) === evidence); }
{ const w = world(); fresh(w); await upToRemovalPending(w); C.resetLockAuthForTests(); storage.clear(); // nothing saved at all (e.g. cleared site data)
  w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = drained(); w.fetches = 0;
  const other = await C.reconcileOnLoad(B.address, w.opts);
  t.ok("reconcile-on-load does nothing for a wallet that doesn't own the pending operation", other.reason === "nothing_pending" && w.state() === "REMOVAL_PENDING");
  const mine = await C.reconcileOnLoad(A.address, w.opts);
  t.ok("reconcile-on-load settles the owner's finalized withdrawal without any signature", mine.ok && w.state() === "RESOLVED" && w.prompts <= 5); }
{ const w = world(); fresh(w); const r = await C.reconcileOnLoad(A.address, w.opts); t.ok("reconcile-on-load with an unlocked lock does nothing", r.reason === "nothing_pending"); }
{ const w = world(); fresh(w); await upToRemovalPending(w); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = facts(); // other holders still have liquidity
  const before = w.prompts; const r = await C.reportLock("removalVerified", { wallet: A.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 170 }, w.opts);
  const v = C.getLockAuthView();
  t.ok("liquidity from other holders remains: the launch stays locked, the evidence is KEPT (not dropped), no error", /liquidity_remains/.test(r.reason) && v.issues.length === 0 && v.waiting.length === 1 && v.waiting[0].remains && w.state() !== "RESOLVED" && queueOf().length === 1);
  await sleep(150); t.ok("it never re-prompts by itself", w.prompts === before + 1);
  w.pool = drained(); await C.authoriseWaiting(w.opts);
  t.ok("'Check again' (a tap) retries it and releases once the whole pool is drained", w.state() === "RESOLVED" && queueOf().length === 0, w.state()); }

// ---- 3. no browser storage: updates are kept in memory, not lost ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  const real = globalThis.localStorage; globalThis.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } };
  C.setLifecycleSigner(w.signer(A, { reject: true }));
  const r = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  t.ok("storage blocked + signature declined: the update is HELD IN MEMORY (not lost) and the person is told", r.ok === false && r.reason === "signature_declined" && C.getLockAuthView().waiting.length === 1 && C.getLockAuthView().storageOk === false);
  C.setLifecycleSigner(w.signer(A)); await C.authoriseWaiting(w.opts);
  t.ok("...and is recorded when the person authorises", w.state() === "TOKEN_CREATED" && C.getLockAuthView().waiting.length === 0);
  const ok = await C.reportLock("abandon", { wallet: A.address, mint: MINT }, w.opts);
  t.ok("with storage blocked, normal updates still work end to end", ok.ok && w.state() === "RESOLVED");
  globalThis.localStorage = real; }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); C.setLifecycleSigner(w.signer(A, { reject: true }));
  const real = globalThis.localStorage; let writes = 0;
  globalThis.localStorage = { getItem: (k) => real.getItem(k), setItem(k, v) { if (k === QUEUE) { writes += 1; throw new Error("QuotaExceededError"); } real.setItem(k, v); }, removeItem: (k) => real.removeItem(k) };
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  await C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  t.ok("storage that refuses WRITES (quota): both updates are kept (the stale saved copy doesn't overwrite memory)", writes >= 2 && C.getLockAuthView().waiting.length === 2 && C.getLockAuthView().storageOk === false);
  globalThis.localStorage = real; C.setLifecycleSigner(w.signer(A)); w.txs.set(SIG_POOL, { state: "finalized" }); await C.authoriseWaiting(w.opts);
  t.ok("...and both are recorded in order once the person authorises", w.state() === "POOL_PENDING" && C.getLockAuthView().waiting.length === 0); }

// ---- 4. no signing prompts during transaction signing, sending and confirmation ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); const before = w.prompts;
  const end = beginTxActivity();
  const r = await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  t.ok("while a transaction is in progress: queued, NO prompt, lock untouched", r.queued === true && r.reason === "transaction_in_progress" && w.prompts === before && w.state() === "TOKEN_RESERVED" && queueOf().length === 1);
  const r2 = await C.authoriseWaiting(w.opts); await sleep(40);
  t.ok("even a tap on 'Authorise now' waits for the transaction to finish", w.prompts === before && r2 === undefined);
  t.ok("the notice is told a transaction is active (so it stays quiet)", C.getLockAuthView().txActive === true);
  end(); await sleep(150);
  t.ok("when the transaction ends the waiting update is recorded (after a short pause)", w.prompts === before + 1 && w.state() === "TOKEN_CREATED" && queueOf().length === 0); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); let endLater = null, armed = true;
  C.setLifecycleSigner(w.signer(A, { onSign: async () => { if (armed) { armed = false; endLater = beginTxActivity(); } } })); // a transaction starts while the first prompt is open
  const p1 = C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  const p2 = C.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts);
  await Promise.all([p1, p2]); const afterFirst = w.prompts;
  t.ok("a transaction that starts mid-queue stops the NEXT prompt (the second update waits)", w.state() === "TOKEN_CREATED" && queueOf().length === 1 && isTxActive(), `${w.state()} ${queueOf().length}`);
  endLater(); w.txs.set(SIG_POOL, { state: "finalized" }); await sleep(150);
  t.ok("...and runs when it is over", w.state() === "POOL_PENDING" && w.prompts === afterFirst + 1); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); C.setLifecycleSigner(w.signer(A, { reject: true }));
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts); const before = w.prompts;
  const end = beginTxActivity(); end(); await sleep(100);
  t.ok("a transaction ending does NOT re-prompt after a decline", w.prompts === before && queueOf().length === 1); }
{ const seen = []; const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
  const R = await loadSrc("lib/txRunner.js", prelude); const tx = { version: 0, message: { recentBlockhash: "bh" }, serialize: () => new Uint8Array(1) };
  const conn = { isBlockhashValid: async () => ({ value: true }), sendRawTransaction: async () => "SIG", getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed" }] }) };
  await R.signSendConfirm({ connection: conn, transaction: tx, signTransaction: async (x) => { seen.push(isTxActive()); return x; }, onStage: (s) => seen.push(`${s}:${isTxActive()}`) });
  t.ok("the real transaction runner marks signing, sending and confirming as active", seen.includes(true) && seen.filter((x) => typeof x === "string").every((x) => x.endsWith(":true")) && isTxActive() === false);
  let thrown; try { await R.signSendConfirm({ connection: conn, transaction: tx, signTransaction: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }); } catch (e) { thrown = e; }
  t.ok("...and always releases, even when the wallet rejects", Boolean(thrown) && isTxActive() === false); }
{ let idle = 0; const off = onTxIdle(() => { idle += 1; }); const e1 = beginTxActivity(), e2 = beginTxActivity(); e1(); const mid = idle; e2(); e2(); off();
  t.ok("txActivity: idle fires once, only when the last one ends, and ending twice is harmless", mid === 0 && idle === 1 && !isTxActive());
  const e3 = beginTxActivity(1000); t.ok("txActivity: a mark that never ended expires (prompts can't be blocked forever)", isTxActive(1000 + MAX_HOLD_MS - 1) && !isTxActive(1000 + MAX_HOLD_MS + 1)); e3(); }

// ---- 5. ordering and duplicates ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); C.setLifecycleSigner(w.signer(A, { reject: true }));
  const pp = { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 };
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  await C.reportLock("poolPending", pp, w.opts); await C.reportLock("poolRunning", { wallet: A.address, mint: MINT, poolId: POOL }, w.opts);
  await C.reportLock("poolPending", pp, w.opts); await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts); await C.reportLock("poolPending", pp, w.opts);
  t.ok("the same report again keeps its place and doesn't duplicate", queueOf().map((i) => i.action).join() === "tokenCreated,poolPending,poolRunning");
  C.setLifecycleSigner(w.signer(A)); w.txs.set(SIG_POOL, { state: "finalized" }); await C.authoriseWaiting(w.opts);
  t.ok("processed strictly in order with no refusals: ends at POOL_RUNNING, no notices", w.state() === "POOL_RUNNING" && C.getLockAuthView().issues.length === 0 && queueOf().length === 0); }
{ const w = world(); fresh(w);
  storage.set(QUEUE, JSON.stringify([
    { id: "m1", action: "removalVerified", wallet: A.address, fields: { mint: MINT, signature: SIG_REM }, createdAt: 1, waitUntil: Date.now() + 600000, lastReason: "awaiting_finalization" },
    { id: "m2", action: "abandon", wallet: A.address, fields: { mint: MINT }, createdAt: 2 },
    { id: "n1", action: "abandon", wallet: A.address, fields: { mint: MINT2 }, createdAt: 3 },
  ]));
  C.resetLockAuthForTests({ keepStorage: true }); C.setLifecycleSigner(w.signer(A));
  await C.reportLock("abandon", { wallet: A.address, mint: id9("Z") }, w.opts); // any report starts a pass; gestures would clear waits, this does not
  const left = queueOf().map((i) => i.id);
  t.ok("a waiting item holds back LATER items of the same mint (order is never inverted) but not other mints", left.includes("m1") && left.includes("m2") && !left.includes("n1"), left.join()); }
function id9(c) { return c.repeat(44).replace(/[0OIl]/g, "9"); }

// ---- 6. two tabs: one processes, nothing is done twice, nothing is lost ----
{ const w = world(); const C1 = await load(), C2 = await load(); C.resetLockAuthForTests(); storage.clear();
  for (const c of [C1, C2]) c.setLifecycleSigner(w.signer(A));
  await C1.acquireGlobalLock(A.address, w.opts); const before = w.prompts;
  const [r1, r2] = await Promise.all([C1.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts), C2.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts)]);
  t.ok("both tabs report the same update at once: it is signed and recorded exactly ONCE", w.prompts === before + 1 && w.state() === "TOKEN_CREATED" && [r1, r2].filter((r) => r.ok).length === 1 && [r1, r2].filter((r) => r.reason === "other_tab").length === 1, JSON.stringify([r1.reason, r2.reason, w.prompts - before]));
  t.ok("the lease is released afterwards", !storage.get(LEASE)); }
{ const w = world(); const C1 = await load(), C2 = await load(); C.resetLockAuthForTests(); storage.clear();
  for (const c of [C1, C2]) c.setLifecycleSigner(w.signer(A));
  await C1.acquireGlobalLock(A.address, w.opts); await C1.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts); const before = w.prompts;
  w.txs.set(SIG_POOL, { state: "finalized" });
  const [a, b] = await Promise.all([C1.reportLock("poolPending", { wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 }, w.opts), C2.reportLock("poolRunning", { wallet: A.address, mint: MINT, poolId: POOL }, w.opts)]);
  await sleep(200); void a; void b; // the holder keeps going through the shared queue by itself
  t.ok("two tabs, different updates: each is applied once, in order, and none is lost", w.state() === "POOL_RUNNING" && w.prompts === before + 2 && queueOf().length === 0 && C1.getLockAuthView().issues.length === 0 && C2.getLockAuthView().issues.length === 0, `${w.state()} ${w.prompts - before} ${queueOf().length}`); }
{ const w = world(); const C1 = await load(); C.resetLockAuthForTests(); storage.clear(); C1.setLifecycleSigner(w.signer(A));
  await C1.acquireGlobalLock(A.address, w.opts); const before = w.prompts;
  storage.set(LEASE, JSON.stringify({ owner: "another-tab", until: Date.now() + 60000 }));
  const r = await C1.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  t.ok("another tab holds the lease: this tab doesn't prompt, the update stays saved", r.reason === "other_tab" && w.prompts === before && queueOf().length === 1 && w.state() === "TOKEN_RESERVED");
  storage.set(LEASE, JSON.stringify({ owner: "another-tab", until: Date.now() - 1 }));
  await C1.authoriseWaiting(w.opts);
  t.ok("a lease left behind by a closed tab expires, and this tab then records it", w.prompts === before + 1 && w.state() === "TOKEN_CREATED"); }

// ---- 7. the recovery record is saved BEFORE the lock is told, and a reporting failure can't stop it ----
{ const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "").replace("${CLUSTER}", "devnet");
  const boom = `const reportLock = () => { throw new Error("boom"); };\n`;
  const M = await loadSrc("lib/removeLiquidity.js", tokenSrc + boom), Ad = await loadSrc("lib/addLiquidity.js", tokenSrc + boom);
  const plan = { burnRaw: 1n, estARaw: 1n, estBRaw: 1n, minARaw: 1n, minBRaw: 1n };
  storage.clear();
  const rem = M.buildRemoveAttempt({ wallet: A.address, poolId: POOL, mint: MINT, lpMint: LP, lpAccount: "ATA", signature: SIG_REM, blockhash: "BH", lastValidBlockHeight: 170, plan, lpBefore: 5n, slippage: 1 });
  let threw = false; try { M.saveRemoveAttempt(rem); } catch { threw = true; }
  t.ok("a failing lock report can't stop the withdrawal recovery record from being saved", !threw && JSON.parse(storage.get(REMOVES))[0].signature === SIG_REM);
  const add = Ad.buildAddAttempt({ wallet: A.address, poolId: POOL, mint: MINT, lpMint: LP, signature: SIG_ADD, blockhash: "BH", lastValidBlockHeight: 160, plan: { ...plan, inputRaw: 1n }, lpBefore: 5n, slippage: 1 });
  threw = false; try { Ad.saveAddAttempt(add); } catch { threw = true; }
  t.ok("...nor the add-liquidity recovery record", !threw && JSON.parse(storage.get("balnex:liquidity-adds:v1:devnet") || "[]").length === 1);
  const order = (file, report, write) => { const s = fs.readFileSync(file, "utf8"); return s.indexOf(write) > -1 && s.indexOf(write) < s.indexOf(report); };
  t.ok("source order: remove record is written before reportLock", order("src/lib/removeLiquidity.js", 'reportLock("removalPending"', "writeRemoves([attempt"));
  t.ok("source order: add record is written before reportLock", order("src/lib/addLiquidity.js", 'reportLock("addPending"', "writeAdds([attempt"));
  const launch = fs.readFileSync("src/lib/launch.js", "utf8");
  t.ok("source order: local launch record is updated before poolRunning / removalVerified / abandon are reported", launch.indexOf('status: "liquidity_created"') < launch.indexOf('reportLock("poolRunning"') && launch.indexOf('status: "completed"') < launch.indexOf('reportLock("removalVerified"') && launch.indexOf('status: "abandoned"') < launch.indexOf('reportLock("abandon"'));
  const pools = fs.readFileSync("src/lib/pools.js", "utf8"); t.ok("source order: the pool record is read back from storage before poolPending is reported", pools.indexOf("browser storage didn't keep the record") < pools.indexOf('reportLock("poolPending"')); }
{ globalThis.localStorage = { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); }, removeItem() { throw new Error("x"); } };
  let threw = false, r; try { r = await C.reportLock("tokenCreated", undefined, w0().opts); } catch { threw = true; }
  t.ok("reportLock never throws, even with unusable arguments and storage", !threw && r?.ok === false);
  globalThis.localStorage = { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) }; }
function w0() { return world(); }

C.resetLockAuthForTests(); storage.clear();
process.exit(t.done("lockQueue (MOCKED)") ? 1 : 0);
