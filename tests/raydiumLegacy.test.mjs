// Regression tests for the legacy (non-V0) Raydium CPMM transaction fix.
//
// IMPORTANT: @solana/web3.js is not loaded here. LegacyTx below is a TEST DOUBLE that mimics the
// one web3.js behaviour in question: compileMessage() throws "Transaction recentBlockhash required"
// when recentBlockhash is unset (web3.js 1.99, src/transaction/legacy.ts). It does not exercise the
// real library, the Raydium SDK, or any network.
import { loadSrc, makeRunner } from "./load.mjs";

const prelude = `class StageError extends Error { constructor(stage, message, d = {}) { super(message); this.stage = stage; this.details = d; this.cause = d.cause; } }`;
const R = await loadSrc("lib/raydium.js", prelude);
const t = makeRunner();

const key = (id) => ({ id, equals: (o) => o?.id === id });
const PAYER = key("payer");

class LegacyTx {
  constructor(feePayer) { this.feePayer = feePayer; this.instructions = [{ n: 1 }, { n: 2 }]; this.recentBlockhash = undefined; this.signed = []; }
  compileMessage() {
    if (!this.recentBlockhash) throw new Error("Transaction recentBlockhash required");
    return { recentBlockhash: this.recentBlockhash };
  }
  partialSign(...s) { this.signed.push(...s); }
}
// Same dispatch as txRunner.messageOf
const messageOf = (tx) => (tx && typeof tx.version !== "undefined" && tx.message ? tx.message : tx.compileMessage());
const conn = (o = {}) => ({ getLatestBlockhash: async (c) => { o.commitment = c; o.calls = (o.calls || 0) + 1; if (o.fail) throw new Error("rpc down"); return { blockhash: "BH123", lastValidBlockHeight: 777 }; } });

// 1. BEFORE the fix: a legacy tx straight from the SDK fails exactly as reported
{ let msg; try { messageOf(new LegacyTx(PAYER)); } catch (e) { msg = e.message; }
  t.ok("legacy tx without blockhash fails to compile (the reported bug)", msg === "Transaction recentBlockhash required", msg); }

// 2. AFTER the fix: blockhash, lastValidBlockHeight and fee payer set; compiles
{ const o = {}; const tx = new LegacyTx(PAYER); const before = JSON.stringify(tx.instructions);
  await R.completeLegacyTransaction(conn(o), { transaction: tx }, PAYER);
  t.ok("blockhash assigned", tx.recentBlockhash === "BH123");
  t.ok("lastValidBlockHeight assigned", tx.lastValidBlockHeight === 777);
  t.ok("uses confirmed commitment by default", o.commitment === "confirmed");
  t.ok("fee payer kept", tx.feePayer === PAYER);
  t.ok("instructions untouched", JSON.stringify(tx.instructions) === before);
  t.ok("messageOf now succeeds", messageOf(tx).recentBlockhash === "BH123");
  t.ok("no signers -> no partialSign", tx.signed.length === 0); }

// 3. Missing fee payer is set; mismatched fee payer is refused
{ const tx = new LegacyTx(undefined); await R.completeLegacyTransaction(conn(), { transaction: tx }, PAYER);
  t.ok("missing fee payer set to wallet", tx.feePayer === PAYER); }
{ let e; try { await R.completeLegacyTransaction(conn(), { transaction: new LegacyTx(key("other")) }, PAYER); } catch (x) { e = x; }
  t.ok("mismatched fee payer refused (prepare stage, not submitted)", e?.stage === "prepare" && e.details.submitted === false); }

// 4. SDK-provided signers sign after the blockhash is set
{ const tx = new LegacyTx(PAYER); const s = [{ k: 1 }, { k: 2 }];
  await R.completeLegacyTransaction(conn(), { transaction: tx, signers: s }, PAYER);
  t.ok("signers partialSign'd", tx.signed.length === 2 && tx.signed[0] === s[0]); }

// 5. Existing blockhash is not replaced (no RPC call)
{ const o = {}; const tx = new LegacyTx(PAYER); tx.recentBlockhash = "KEEP";
  await R.completeLegacyTransaction(conn(o), { transaction: tx }, PAYER);
  t.ok("existing blockhash preserved, no RPC call", tx.recentBlockhash === "KEEP" && !o.calls); }

// 6. RPC failure -> readable StageError, nothing submitted
{ let e; try { await R.completeLegacyTransaction(conn({ fail: true }), { transaction: new LegacyTx(PAYER) }, PAYER); } catch (x) { e = x; }
  t.ok("getLatestBlockhash failure wrapped", e?.stage === "prepare" && e.details.submitted === false && /rpc down/.test(e.message)); }

// 7. V0 unchanged: no RPC call, no mutation, same object
{ const o = {}; const msg = { recentBlockhash: "V0BH" }; const tx = { version: 0, message: msg, serialize() {} };
  const built = { transaction: tx, signers: [{ k: 1 }] };
  const out = await R.completeLegacyTransaction(conn(o), built, PAYER);
  t.ok("V0 passed through unchanged", out === built && out.transaction === tx && tx.message === msg && msg.recentBlockhash === "V0BH");
  t.ok("V0 makes no RPC call", !o.calls); }

process.exit(t.done("raydiumLegacy") ? 1 : 0);
