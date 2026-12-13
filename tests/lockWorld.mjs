// Shared MOCKED fixtures for the lock client tests: the real server code on an in-memory store, a fake Devnet, and a fake wallet
// whose signMessage is a real Ed25519 signature. Nothing here touches a network; signTransaction must never be called.
import crypto from "node:crypto";
import { createHandler, createMemoryStore, LIMITS } from "../server/lifecycleLock.js";
import { encodeBase58 } from "../src/lib/poolEvidence.js";

export const id = (c, n = 44) => c.repeat(n).slice(0, n).replace(/[0OIl]/g, "9");
export const MINT = id("M"), MINT2 = id("N"), POOL = id("P"), LP = id("L");
export const SIG_TOK = id("t", 88), SIG_POOL = id("p", 88), SIG_ADD = id("a", 88), SIG_REM = id("r", 88);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const mkWallet = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return { address: encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")), sign: (u8) => Uint8Array.from(crypto.sign(null, Buffer.from(u8), privateKey)) };
};
export const A = mkWallet(), B = mkWallet();
export const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: A.address, solReserve: 5n, tokenReserve: 9n, mintSupply: 1000n, stateLpSupply: 1100n, lockedLp: 100n, hasLiquidity: true, drained: false, ...o });
export const drained = () => facts({ mintSupply: 0n, stateLpSupply: 100n, hasLiquidity: false, drained: true });

export function world(limits = LIMITS) {
  const w = { now: 9_000_000, pool: facts(), mints: new Set([MINT]), txs: new Map(), heights: { confirmed: 100, finalized: 100 }, lp: new Map(), prompts: 0, txSignCalls: 0, netDown: false, fetches: 0 };
  w.store = createMemoryStore({ now: () => w.now });
  w.chain = {
    pool: async () => w.pool, mintExists: async (m) => w.mints.has(m), txCheck: async (s) => w.txs.get(s) || { state: "notfound" },
    blockHeight: async (c = "confirmed") => w.heights[c], lpBalanceRaw: async (wal, m) => String(w.lp.get(`${wal}:${m}`) ?? "0"),
  };
  const handler = createHandler({ store: w.store, chain: w.chain, now: () => w.now, limits, logger: { error() {} } });
  w.fetchImpl = async (url, init) => {
    w.fetches += 1;
    if (w.netDown) throw new TypeError("fetch failed");
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; }, set statusCode(v) { this.status = v; } };
    const headers = { origin: "https://x.app", host: "x.app", "content-type": "application/json", "x-vercel-forwarded-for": "198.51.100.5" };
    if (!init?.body) await handler({ method: "GET", url: String(url), headers }, res); // the status read
    else await handler({ method: "POST", headers, body: JSON.parse(init.body) }, res);
    return { ok: res.status < 400, status: res.status, headers: { get: (k) => res.headers[k] ?? null }, json: async () => JSON.parse(res.text) };
  };
  w.opts = { fetchImpl: (u, i) => w.fetchImpl(u, i) };
  w.record = () => { const v = w.store.map.get("balnex:global-lifecycle-lock:v1:devnet"); return v ? JSON.parse(v) : null; };
  w.state = () => w.record()?.state || "UNLOCKED";
  w.signer = (who, o = {}) => ({
    wallet: who.address,
    signMessage: async (bytes) => { w.prompts += 1; if (o.onSign) await o.onSign(); if (o.reject) throw new Error("User rejected the request"); return who.sign(bytes); },
    signTransaction: () => { w.txSignCalls += 1; throw new Error("must never be called"); },
    readBlockHeight: async () => w.heights.confirmed,
    ...(o.noFinalityCheck ? {} : { isFinalized: async (sig) => w.txs.get(sig)?.state === "finalized" }),
  });
  return w;
}
