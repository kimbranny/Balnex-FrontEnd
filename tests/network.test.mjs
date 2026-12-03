// Cluster/genesis-hash check. Uses fake connections only: no RPC is contacted.
import { loadSrc, makeRunner } from "./load.mjs";

const prelude = `class StageError extends Error { constructor(stage, message, d = {}) { super(message); this.stage = stage; this.details = d; } }`;
const N = await loadSrc("lib/network.js", prelude);
const t = makeRunner();
const G = N.GENESIS_HASHES;
const conn = (fn) => ({ getGenesisHash: fn });

// Expected cluster comes from config (the loader pins CLUSTER to "devnet" for tests)
{ const r = await N.checkNetwork(conn(async () => G.devnet));
  t.ok("default expected cluster = configured cluster (devnet)", r.expected === "devnet" && r.status === "ok"); }
t.ok("devnet and mainnet hashes differ and are non-empty", G.devnet !== G.mainnet && G.devnet.length > 30 && G.mainnet.length > 30);

// Match / mismatch
{ const r = await N.checkNetwork(conn(async () => G.devnet), { expected: "devnet" });
  t.ok("devnet RPC for devnet app: ok", r.status === "ok" && r.detected === "devnet"); }
{ const r = await N.checkNetwork(conn(async () => G.mainnet), { expected: "devnet" });
  t.ok("mainnet RPC for devnet app: mismatch", r.status === "mismatch" && r.detected === "mainnet");
  t.ok("mismatch message names both clusters", /Mainnet/.test(r.message) && /Devnet/.test(r.message));
  t.ok("mismatch message avoids the word 'network' (friendlyError would rewrite it)", !/network/i.test(r.message)); }
{ const r = await N.checkNetwork(conn(async () => G.devnet), { expected: "mainnet" });
  t.ok("devnet RPC for mainnet app: mismatch", r.status === "mismatch" && r.detected === "devnet"); }
{ const r = await N.checkNetwork(conn(async () => "9".repeat(44)), { expected: "devnet" });
  t.ok("unrecognised genesis hash (e.g. localnet): mismatch, detected null", r.status === "mismatch" && r.detected === null); }

// RPC failure / timeout / bad reply are UNKNOWN, never a mismatch
{ const r = await N.checkNetwork(conn(async () => { throw new Error("429 Too Many Requests"); }));
  t.ok("RPC error: unknown (not mismatch)", r.status === "unknown" && r.reason === "rpc_error"); }
{ const r = await N.checkNetwork(conn(() => { throw new Error("sync throw"); }));
  t.ok("synchronous throw: unknown (not mismatch)", r.status === "unknown" && r.reason === "rpc_error"); }
{ const t0 = Date.now(); const r = await N.checkNetwork(conn(() => new Promise(() => {})), { timeoutMs: 30 });
  t.ok("hung RPC: unknown/timeout after the timeout", r.status === "unknown" && r.reason === "timeout" && Date.now() - t0 < 1000); }
for (const bad of [undefined, null, "", 42, {}]) {
  const r = await N.checkNetwork(conn(async () => bad));
  t.ok(`malformed reply ${JSON.stringify(bad)}: unknown`, r.status === "unknown" && r.reason === "bad_response");
}
{ const r = await N.checkNetwork(conn(async () => G.devnet), { expected: "nonsense" });
  t.ok("unsupported expected cluster: unknown, not a false mismatch", r.status === "unknown" && r.reason === "no_expected_hash"); }

// Guard used before transactions
{ let e; try { await N.assertExpectedNetwork(conn(async () => G.mainnet), { expected: "devnet" }); } catch (x) { e = x; }
  t.ok("assert throws StageError on confirmed mismatch", e?.stage === "prepare" && e.details.submitted === false && e.details.networkMismatch === true);
  t.ok("assert message says nothing was sent", /Nothing was sent/.test(e?.message || "")); }
{ const r = await N.assertExpectedNetwork(conn(async () => G.devnet), { expected: "devnet" }); t.ok("assert passes on match", r.status === "ok"); }
{ let threw = false; let r; try { r = await N.assertExpectedNetwork(conn(async () => { throw new Error("down"); })); } catch { threw = true; }
  t.ok("assert does NOT block when RPC check fails (unknown)", !threw && r.status === "unknown"); }
{ let threw = false; try { await N.assertExpectedNetwork(conn(() => new Promise(() => {})), { timeoutMs: 20 }); } catch { threw = true; }
  t.ok("assert does NOT block on timeout", !threw); }

// Labels
t.ok("labels reflect cluster", N.clusterLabel("devnet") === "Solana Devnet" && N.clusterLabel("mainnet") === "Solana Mainnet" && N.clusterLabel() === "Solana Devnet");
t.ok("phantom note doesn't claim wallet network can be read", /can't read/.test(N.PHANTOM_NOTE));


// ---- Mainnet fails closed when the cluster can't be verified (real funds) ----
{
  const stop = async (c, o) => { try { await N.assertExpectedNetwork(c, o); return null; } catch (e) { return e; } };
  let e = await stop(conn(async () => { throw new Error("down"); }), { expected: "mainnet" });
  t.ok("Mainnet + RPC error: blocked, nothing sent", e?.details?.submitted === false && e.details.networkUnverified === true && /Nothing was sent|nothing was sent/.test(e.message));
  e = await stop(conn(() => new Promise(() => {})), { expected: "mainnet", timeoutMs: 20 });
  t.ok("Mainnet + timeout: blocked", e?.details?.networkUnverified === true);
  e = await stop(conn(async () => "short"), { expected: "mainnet" });
  t.ok("Mainnet + malformed reply: blocked", e?.details?.networkUnverified === true);
  e = await stop(conn(async () => G.mainnet), { expected: "mainnet" });
  t.ok("Mainnet + matching genesis: allowed", e === null);
  e = await stop(conn(async () => G.devnet), { expected: "mainnet" });
  t.ok("Mainnet expected but RPC is Devnet: mismatch, blocked", e?.details?.networkMismatch === true);
  e = await stop(conn(async () => { throw new Error("down"); }), { expected: "devnet" });
  t.ok("Devnet + RPC error: still allowed (unchanged behaviour)", e === null);
  e = await stop(conn(async () => { throw new Error("down"); }), { expected: "mainnet", strictUnknown: false });
  t.ok("strictUnknown:false override keeps the lenient behaviour", e === null);
}
process.exit(t.done("network check") ? 1 : 0);
