// MOCKED (real server code + in-memory store + fake Devnet + fake wallet; nothing is sent, no transaction is created, signed,
// simulated or broadcast). Issue: "Launch lock update not accepted (no_active_launch)". Pool lifecycle reports are only sent for a
// launch the shared lock already holds for this wallet and mint; otherwise nothing is signed or sent and one plain note is shown.
// The server rules are unchanged: a report that does reach it for a missing launch is still refused.
import fs from "node:fs";
import { makeRunner, loadSrc, storage } from "./load.mjs";
import { A, B, MINT, MINT2, POOL, SIG_TOK, SIG_POOL, world } from "./lockWorld.mjs";
const t = makeRunner();
const C = await loadSrc("lib/lifecycleClient.js");
const fresh = (w, who = A) => { C.resetLockAuthForTests(); storage.clear(); C.setLifecycleSigner(w.signer(who)); };
const pending = (mint = MINT) => ({ wallet: A.address, mint, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });

// ---- no launch at all (the lock is UNLOCKED, exactly the state seen on the preview) ----
{ const w = world(); fresh(w);
  const a = await C.reportLock("poolPending", pending(), w.opts);
  const b = await C.reportLock("poolRunning", { wallet: A.address, mint: MINT, poolId: POOL }, w.opts);
  const v = C.getLockAuthView();
  t.ok("UNLOCKED: poolPending is not sent and no wallet prompt opens", a.skipped === true && a.reason === "no_matching_launch" && w.prompts === 0);
  t.ok("UNLOCKED: poolRunning is not sent either", b.skipped === true && w.prompts === 0 && w.state() === "UNLOCKED");
  t.ok("nothing is queued and NO red 'not accepted' notice appears", v.waiting.length === 0 && v.issues.length === 0);
  t.ok("one plain, neutral note explains it and points at Register Existing Pool", v.notes.length === 1 && /no active launch/.test(v.notes[0].message) && /Register Existing Pool/.test(v.notes[0].message));
  C.dismissLockIssues(); t.ok("the note can be dismissed", C.getLockAuthView().notes.length === 0); }

// ---- a reservation that never became a token ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts); const before = w.prompts;
  const r = await C.reportLock("poolPending", pending(), w.opts);
  t.ok("TOKEN_RESERVED only: no pool report, no prompt, lock untouched", r.skipped === true && w.prompts === before && w.state() === "TOKEN_RESERVED"); }

// ---- a matching launch: unchanged behaviour ----
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts);
  const r = await C.reportLock("poolPending", pending(), w.opts);
  t.ok("matching launch (TOKEN_CREATED): poolPending is sent and recorded as before", r.ok === true && w.state() === "POOL_PENDING" && C.getLockAuthView().notes.length === 0); }
{ const w = world(); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  const t1 = C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts); // still queued when the pool report is made
  const r = await C.reportLock("poolPending", pending(), w.opts); await t1;
  t.ok("a tokenCreated report still in the queue is never skipped past: both land in order", r.ok === true && w.state() === "POOL_PENDING" && C.getLockAuthView().notes.length === 0); }

// ---- another mint or another wallet holds the lock ----
{ const w = world(); w.mints.add(MINT2); fresh(w); await C.acquireGlobalLock(A.address, w.opts);
  await C.reportLock("tokenCreated", { wallet: A.address, mint: MINT, signature: SIG_TOK }, w.opts); const before = w.prompts;
  const r = await C.reportLock("poolPending", pending(MINT2), w.opts);
  t.ok("a different mint's pool report is not sent while this launch holds the lock", r.skipped === true && w.prompts === before && w.state() === "TOKEN_CREATED"); }
{ const w = world(); fresh(w, B); await C.acquireGlobalLock(B.address, w.opts);
  await C.reportLock("tokenCreated", { wallet: B.address, mint: MINT, signature: SIG_TOK }, w.opts); const before = w.prompts;
  C.setLifecycleSigner(w.signer(A)); const r = await C.reportLock("poolPending", pending(), w.opts);
  t.ok("another wallet's launch: this wallet's pool report is not sent", r.skipped === true && w.prompts === before && w.state() === "TOKEN_CREATED"); }

// ---- the status can't be read: the server stays the judge ----
{ const w = world(); fresh(w); w.netDown = true; const r = await C.reportLock("poolPending", pending(), w.opts);
  t.ok("status unreadable: the report is queued as before (never silently dropped)", !r.skipped && C.getLockAuthView().waiting.length === 1); }

// ---- the server still refuses it (defence in depth: the strict rule is unchanged) ----
{ const w = world(); fresh(w);
  const { route } = await import("../server/lifecycleLock.js");
  const raw0 = (req) => route({ store: w.store, chain: w.chain, req: { cluster: "devnet", ...req }, now: () => w.now });
  const c = await raw0({ action: "challenge", forAction: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150 });
  const raw = c.ok ? await raw0({ action: "poolPending", wallet: A.address, mint: MINT, poolId: POOL, signature: SIG_POOL, lastValidBlockHeight: 150, nonce: c.nonce, proofSignature: A.sign(c.message) }) : c;
  t.ok("server-side: poolPending with no launch is still refused (no_active_launch)", raw?.reason === "no_active_launch"); }
{ const w = world(); fresh(w); // an item that was queued earlier and now reaches the server: neutral note, not the red error
  const q = JSON.stringify([{ id: "x1", action: "poolRunning", wallet: A.address, fields: { mint: MINT, poolId: POOL }, createdAt: Date.now(), tries: 0 }]);
  storage.set("balnex:lock-auth-queue:v1:devnet", q); await C.authoriseWaiting(w.opts); const v = C.getLockAuthView();
  t.ok("an older queued pool report the server refuses becomes the neutral note, not 'Launch lock update not accepted'", v.issues.length === 0 && v.notes.length === 1 && v.waiting.length === 0 && w.state() === "UNLOCKED"); }

// ---- local launch record guard ----
{ globalThis.__lockReports = []; globalThis.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} }; globalThis.Event ||= class {};
  const L = await loadSrc("lib/launch.js");
  L.markLiquidityCreated(A.address, MINT, { poolId: POOL, lpMint: "L" });
  t.ok("no local launch record: poolRunning is NOT reported", globalThis.__lockReports.filter((x) => x[0] === "poolRunning").length === 0);
  L.startLaunch({ wallet: A.address, mint: MINT, name: "n", symbol: "s", signature: SIG_TOK, decimals: 6 });
  L.markLiquidityCreated(A.address, MINT, { poolId: POOL, lpMint: "L" });
  t.ok("with a local launch record it is reported as before", globalThis.__lockReports.filter((x) => x[0] === "poolRunning").length === 1); }

// ---- scope: server lifecycle rules and signing untouched ----
const machine = fs.readFileSync("src/lib/lifecycleMachine.js", "utf8");
t.ok("the server state machine still refuses pool reports without a launch", /return done\(record, refuse\("no_active_launch"/.test(machine));
t.ok("no automatic acquire or adoption was added to the pool flow", !/acquireGlobalLock|adoptExistingPool/.test(fs.readFileSync("src/lib/pools.js", "utf8") + fs.readFileSync("src/lib/launch.js", "utf8")));
t.done("launchCoordination (MOCKED)");
