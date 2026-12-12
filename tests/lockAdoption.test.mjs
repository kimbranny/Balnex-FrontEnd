// MOCKED (in-memory store, fake Devnet, real Ed25519 signatures made with Node's crypto standing in for Phantom's signMessage;
// nothing touches a network and no transaction exists). Registering the EXISTING pool in the global lifecycle lock, the
// single-use signed challenge, the LP-mint trust fix and the stricter "pool fully drained" unlock.
import crypto from "node:crypto";
import { makeRunner } from "./load.mjs";
import { challengeMessage, createHandler, createMemoryStore, parseRequest, route, verifyWalletSignature } from "../server/lifecycleLock.js";
import { encodeBase58 } from "../src/lib/poolEvidence.js";
import { SIGNED_ACTIONS, transition } from "../src/lib/lifecycleMachine.js";
const t = makeRunner();
const id = (c, n = 44) => c.repeat(n).slice(0, n).replace(/[0OIl]/g, "9");
const MINT = id("M"), POOL = id("P"), LP = id("L"), BOGUS_LP = id("Z"), SIG_REM = id("r", 88);
const wallet = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519"); const x = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"); return { address: encodeBase58(x), sign: (text) => crypto.sign(null, Buffer.from(text), privateKey).toString("base64") }; };
const W = wallet(), OTHER = wallet();
const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: W.address, solReserve: 500n, tokenReserve: 900n, mintSupply: 1000n, stateLpSupply: 1100n, lockedLp: 100n, hasLiquidity: true, drained: false, ...o });
const drained = () => facts({ mintSupply: 0n, stateLpSupply: 100n, hasLiquidity: false, drained: true });

function world() {
  const w = { now: 5_000_000, pool: facts(), mints: new Set([MINT]), lp: new Map(), txs: new Map(), down: false, height: 10 };
  w.store = createMemoryStore({ now: () => w.now });
  w.chain = {
    pool: async () => { if (w.down) throw new Error("rpc down"); return w.pool; },
    mintExists: async (m) => { if (w.down) throw new Error("rpc down"); return w.mints.has(m); },
    txCheck: async (s) => w.txs.get(s) || { state: "notfound" }, blockHeight: async () => w.height,
    lpBalanceRaw: async (wal, mint) => String(w.lp.get(`${wal}:${mint}`) ?? "0"),
  };
  w.raw = (req) => route({ store: w.store, chain: w.chain, req: { cluster: "devnet", ...req }, now: () => w.now });
  // Signed actions are signed automatically for the two known test wallets (a real challenge, signed with a real Ed25519 key), unless the
  // test supplies its own nonce / signature. Authorisation edge cases are in lockAuth.test.mjs.
  w.call = async (req) => {
    if (SIGNED_ACTIONS.includes(req.action) && !req.nonce) {
      const signer = [W, OTHER].find((x) => x.address === req.wallet);
      if (signer) {
        const c = await w.raw({ ...req, action: "challenge", forAction: req.action });
        if (!c.ok) return c;
        return w.raw({ ...req, nonce: c.nonce, proofSignature: signer.sign(c.message) });
      }
    }
    return w.raw(req);
  };
  w.record = () => { const v = w.store.map.get("balnex:global-lifecycle-lock:v1:devnet"); return v ? JSON.parse(v) : null; };
  w.adopt = async (signer = W, over = {}) => {
    const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: signer.address, poolId: POOL });
    return w.call({ action: "adoptExisting", wallet: signer.address, poolId: POOL, nonce: c.nonce, proofSignature: signer.sign(c.message), ...over });
  };
  return w;
}

// ---- the signature primitive ----
{ const m = "hello"; const s = W.sign(m);
  t.ok("a valid Ed25519 signature verifies", verifyWalletSignature({ wallet: W.address, message: m, signatureBase64: s }));
  t.ok("a different message fails", !verifyWalletSignature({ wallet: W.address, message: "hellO", signatureBase64: s }));
  t.ok("a different wallet fails", !verifyWalletSignature({ wallet: OTHER.address, message: m, signatureBase64: s }));
  t.ok("malformed input fails closed, never throws", !verifyWalletSignature({ wallet: "x", message: m, signatureBase64: "AAAA" }) && !verifyWalletSignature({ wallet: W.address, message: m, signatureBase64: "" }) && !verifyWalletSignature({}));
  const m2 = challengeMessage({ cluster: "devnet", scope: { action: "adoptExisting", wallet: W.address, poolId: POOL }, nonce: "n", expires: 1 }); t.ok("the signed text says it is a message, not a transaction", /sends no transaction/.test(m2) && /poolId: /.test(m2) && /Nonce: /.test(m2)); }

// ---- adoption: success ----
{ const w = world(); const r = await w.adopt();
  t.ok("creator wallet + valid challenge + verified pool -> POOL_RUNNING", r.ok && r.state === "POOL_RUNNING" && r.view.state === "POOL_RUNNING" && r.view.locked);
  const rec = w.record();
  t.ok("everything recorded comes from the chain: mint, LP mint, evidence", rec.mint === MINT && rec.lpMint === LP && rec.poolId === POOL && rec.wallet === W.address && rec.adopted === true && rec.evidence.lpMintSupply === "1000");
  t.ok("history says it was registered after on-chain verification", JSON.stringify(rec.history).includes("existing pool registered"));
  t.ok("it is now locked for everyone else", (await w.call({ action: "acquire", wallet: OTHER.address, reservationId: "res-aaaa-1111" })).reason === "locked");
  t.ok("an adopted pool can't be abandoned", !(await w.call({ action: "abandon", wallet: W.address, mint: MINT })).ok); }

// ---- adoption: refusals (nothing is written) ----
const refused = async (label, mk, reason) => { const w = world(); const r = await mk(w); t.ok(label, r.ok === false && (!reason || r.reason === reason) && w.record()?.state !== "POOL_RUNNING", JSON.stringify(r)); return w; };
await refused("challenge is single use: a replay is refused", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }); const req = { action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: W.sign(c.message) }; await w.call(req); w.store.map.delete("balnex:global-lifecycle-lock:v1:devnet"); return w.call(req); }, "challenge_invalid");
await refused("no challenge / invented nonce is refused", (w) => w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: "a".repeat(32), proofSignature: W.sign("x") }), "challenge_invalid");
await refused("missing signature is refused", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }); return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce }); }, "challenge_invalid");
await refused("a signature by a DIFFERENT key is refused", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }); return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: OTHER.sign(c.message) }); }, "bad_signature");
await refused("a signature over different text is refused", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }); return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: W.sign(c.message + "!") }); }, "bad_signature");
await refused("a challenge for another wallet can't be used", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: OTHER.address, poolId: POOL }); return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: W.sign(c.message) }); }, "challenge_invalid");
await refused("a challenge for another pool can't be used", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: id("Q") }); return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: W.sign(c.message) }); }, "challenge_invalid");
await refused("an expired challenge is refused", async (w) => { const c = await w.call({ action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }); w.now += 6 * 60 * 1000; return w.call({ action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.nonce, proofSignature: W.sign(c.message) }); }, "challenge_invalid");
await refused("only the pool's CREATOR may adopt it (valid signature, wrong wallet)", (w) => w.adopt(OTHER), "not_pool_creator");
await refused("pool not found -> not verified, nothing written", (w) => { w.pool = { ok: false, reason: "not_found" }; return w.adopt(); }, "pool_not_verified");
await refused("inconsistent LP supply (ambiguous) -> refused", (w) => { w.pool = { ok: false, reason: "lp_supply_inconsistent", detail: "x" }; return w.adopt(); }, "pool_not_verified");
await refused("unreadable chain -> chain_unavailable, nothing written", (w) => { w.down = true; return w.adopt(); }, "chain_unavailable");
await refused("pool reported unreadable -> chain_unavailable", (w) => { w.pool = { ok: false, reason: "unreadable", detail: "x" }; return w.adopt(); }, "chain_unavailable");
await refused("token mint missing on-chain -> refused", (w) => { w.mints.clear(); return w.adopt(); }, "mint_not_found");
{ const w = await refused("an already-empty pool needs no lock: nothing is written", (w) => { w.pool = drained(); return w.adopt(); }, "pool_has_no_liquidity"); t.ok("...and the lock stays UNLOCKED", w.record() === null); }
await refused("adoption never overrides an active lock", async (w) => { await w.call({ action: "acquire", wallet: OTHER.address, reservationId: "res-bbbb-2222" }); return w.adopt(); }, "locked");
{ const w = world(); const r = await transition(null, { action: "adoptExisting", wallet: W.address, poolId: POOL }, w.chain, w.now);
  t.ok("the machine refuses adoption without the server's proof flag", r.result.reason === "not_authorised" && r.changed === false);
  const p = parseRequest({ cluster: "devnet", action: "adoptExisting", wallet: W.address, poolId: POOL, proof: true });
  t.ok("a client can't smuggle the proof flag in (stripped at parse)", p.proof === undefined); }

// ---- inspectPool is read-only ----
{ const w = world(); const r = await w.call({ action: "inspectPool", poolId: POOL });
  t.ok("inspectPool reports chain evidence and never touches the lifecycle record", r.ok && r.evidence.lpMint === LP && r.hasLiquidity === true && r.drained === false && w.record() === null);
  w.pool = { ok: false, reason: "lp_supply_inconsistent", detail: "pool lp_supply 5 vs LP mint supply 3" }; w.now += 20_000; // past the short inspect cache
  const bad = await w.call({ action: "inspectPool", poolId: POOL }); t.ok("an inconsistent pool is reported with the reason, not hidden", !bad.ok && bad.reason === "lp_supply_inconsistent" && /pool lp_supply/.test(bad.detail)); }

// ---- LP mint trust gap + strict RESOLVED ----
async function adopted() { const w = world(); await w.adopt(); w.lp.set(`${W.address}:${LP}`, 500); return w; }
const removal = (w, o = {}) => w.call({ action: "removalVerified", wallet: W.address, mint: MINT, signature: SIG_REM, lastValidBlockHeight: 150, ...o });
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W.address}:${BOGUS_LP}`, 0);
  const r = await removal(w, { lpMint: BOGUS_LP });
  t.ok("a client-supplied LP mint is IGNORED: a zero-balance fake LP mint can't unlock", !r.ok && w.record().state !== "RESOLVED" && w.record().lpMint === LP); }
{ const w = await adopted(); const r = await w.call({ action: "removalPending", wallet: W.address, mint: MINT, poolId: POOL, lpMint: BOGUS_LP, signature: SIG_REM, lastValidBlockHeight: 150 });
  t.ok("removalPending can't change the recorded LP mint either", r.ok && w.record().lpMint === LP && w.record().pending.lpMint === LP); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W.address}:${LP}`, 0);
  const r = await removal(w);
  t.ok("this wallet at zero but OTHER holders still have LP -> NOT resolved, stays locked", !r.ok && r.reason === "liquidity_remains_in_pool" && w.record().state === "POOL_RUNNING" && r.lpMintSupply === "1000"); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true });
  const r = await removal(w); t.ok("this wallet still holds LP -> partial removal, stays locked", !r.ok && r.reason === "liquidity_remains" && w.record().state === "POOL_RUNNING"); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W.address}:${LP}`, 0); w.pool = drained();
  const r = await removal(w);
  t.ok("whole LP mint supply is zero + confirmed + touches pool + wallet at zero -> RESOLVED", r.ok && r.state === "RESOLVED" && w.record().state === "RESOLVED");
  t.ok("RESOLVED frees the lock for a new launch", (await w.call({ action: "acquire", wallet: OTHER.address, reservationId: "res-cccc-3333" })).ok); }
for (const [label, mutate, reason] of [
  ["pool unreadable at the moment of the unlock check -> RECOVERY_REQUIRED, not unlocked", (w) => { w.pool = { ok: false, reason: "unreadable", detail: "x" }; }, "removal_pool_unverified"],
  ["pool now inconsistent -> RECOVERY_REQUIRED, not unlocked", (w) => { w.pool = { ok: false, reason: "lp_supply_inconsistent" }; }, "removal_pool_unverified"],
  ["pool belongs to a different token -> RECOVERY_REQUIRED, not unlocked", (w) => { w.pool = drained(); w.pool.mint = id("X"); }, "pool_token_mismatch"],
]) { const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W.address}:${LP}`, 0); mutate(w);
  const r = await removal(w); t.ok(label, !r.ok && r.reason === reason && w.record().state === "RECOVERY_REQUIRED" && (await w.call({ action: "status" })).view.locked); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.pool = drained(); w.chain.lpBalanceRaw = async () => { throw new Error("rpc"); };
  const r = await removal(w); t.ok("wallet LP balance unreadable -> RECOVERY_REQUIRED, not unlocked", r.reason === "removal_balance_unreadable" && w.record().state === "RECOVERY_REQUIRED"); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: true }); w.lp.set(`${W.address}:${LP}`, 0); w.pool = drained(); w.down = true;
  const r = await removal(w); t.ok("the whole chain down -> never unlocks", !r.ok && w.record().state !== "RESOLVED"); }
{ const w = await adopted(); w.txs.set(SIG_REM, { state: "finalized", touchesPool: false }); w.lp.set(`${W.address}:${LP}`, 0); w.pool = drained();
  const r = await removal(w); t.ok("a confirmed transaction that doesn't touch the pool can't unlock even if everything else looks drained", !r.ok && w.record().state === "RECOVERY_REQUIRED"); }

// ---- other transitions now verify through the same strict pool check ----
{ const w = world(); await w.call({ action: "acquire", wallet: W.address, reservationId: "res-dddd-4444" }); await w.call({ action: "tokenCreated", wallet: W.address, mint: MINT });
  w.pool = { ok: false, reason: "address_mismatch" }; t.ok("poolRunning refuses a pool that fails the full check", (await w.call({ action: "poolRunning", wallet: W.address, mint: MINT, poolId: POOL, lpMint: BOGUS_LP })).reason === "pool_not_verified");
  w.pool = facts({ mint: id("X") }); t.ok("poolRunning refuses a pool for a different token", (await w.call({ action: "poolRunning", wallet: W.address, mint: MINT, poolId: POOL })).reason === "pool_token_mismatch");
  w.pool = facts({ mintSupply: 0n, hasLiquidity: false, drained: true }); t.ok("poolRunning refuses a pool with no liquidity", (await w.call({ action: "poolRunning", wallet: W.address, mint: MINT, poolId: POOL })).reason === "pool_has_no_liquidity");
  w.pool = facts(); const ok = await w.call({ action: "poolRunning", wallet: W.address, mint: MINT, poolId: POOL, lpMint: BOGUS_LP });
  t.ok("poolRunning stores the CHAIN's LP mint, not the request's", ok.ok && w.record().lpMint === LP); }

// ---- handler level: origin check, challenge endpoint, fail closed ----
{ const w = world(); const handler = createHandler({ store: w.store, chain: w.chain, now: () => w.now, logger: { error() {} } });
  const call = async (body, headers = { origin: "https://x.app", host: "x.app", "content-type": "application/json" }) => { const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } }; await handler({ method: "POST", headers, body }, res); return { status: res.status, body: JSON.parse(res.text) }; };
  const c = await call({ cluster: "devnet", action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL });
  t.ok("handler: challenge issued with a message to sign", c.status === 200 && c.body.ok && /Nonce:/.test(c.body.message));
  const a = await call({ cluster: "devnet", action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: c.body.nonce, proofSignature: W.sign(c.body.message) });
  t.ok("handler: adoption through the HTTP path works end to end", a.status === 200 && a.body.ok && a.body.view.state === "POOL_RUNNING");
  const x = await call({ cluster: "devnet", action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL }, { host: "x.app", "content-type": "application/json" });
  t.ok("handler: a request without a same-origin header is refused", x.status === 403);
  const m = await call({ cluster: "mainnet-beta", action: "challenge", forAction: "adoptExisting", wallet: W.address, poolId: POOL });
  t.ok("handler: Mainnet is refused", m.status === 400);
  const bad = await call({ cluster: "devnet", action: "adoptExisting", wallet: W.address, poolId: POOL, nonce: "zz", proofSignature: "x" });
  t.ok("handler: malformed proof fields are rejected at validation", bad.status === 400); }
process.exit(t.done("lockAdoption (MOCKED)") ? 1 : 0);
