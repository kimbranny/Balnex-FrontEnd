import { loadSrc } from "./load.mjs";
const m = await loadSrc("lib/txPrepare.js");
let pass = 0, fail = 0;
const check = (n, ok) => (ok ? pass++ : (fail++, console.log("FAIL", n)));
// Mimics web3.js Transaction.compileMessage(): it throws when recentBlockhash / feePayer are unset.
const legacyTx = () => ({
  recentBlockhash: undefined, feePayer: undefined,
  compileMessage() {
    if (!this.recentBlockhash) throw new Error("Transaction recentBlockhash required");
    if (!this.feePayer) throw new Error("Transaction feePayer required");
    return { recentBlockhash: this.recentBlockhash };
  },
});
const conn = () => { const c = { calls: 0, getLatestBlockhash: async (cm) => { c.calls++; c.commitment = cm; return { blockhash: "BH1", lastValidBlockHeight: 99 }; } }; return c; };
const payer = { toBase58: () => "payer" };

let tx = legacyTx(), threw = "";
try { tx.compileMessage(); } catch (e) { threw = e.message; }
check("REPRODUCES: SDK-style legacy tx fails with 'Transaction recentBlockhash required'", threw === "Transaction recentBlockhash required");

const c = conn();
await m.finalizeLegacyTransaction(c, tx, payer);
check("blockhash and fee payer are set, compileMessage now works", tx.recentBlockhash === "BH1" && tx.feePayer === payer && tx.compileMessage().recentBlockhash === "BH1");
check("exactly one RPC call, confirmed commitment", c.calls === 1 && c.commitment === "confirmed" && tx.lastValidBlockHeight === 99);

const c2 = conn(); const full = legacyTx(); full.recentBlockhash = "KEEP"; full.feePayer = { x: 1 };
await m.finalizeLegacyTransaction(c2, full, payer);
check("existing blockhash/fee payer are kept, no RPC call", full.recentBlockhash === "KEEP" && full.feePayer.x === 1 && c2.calls === 0);

const c3 = conn(); const v0 = { version: 0, message: { recentBlockhash: "V" } };
check("VersionedTransaction untouched, no RPC call", (await m.finalizeLegacyTransaction(c3, v0, payer)) === v0 && c3.calls === 0 && !("recentBlockhash" in v0));

let err; try { await m.finalizeLegacyTransaction({ getLatestBlockhash: async () => { throw new Error("rpc down"); } }, legacyTx(), payer); } catch (e) { err = e; }
check("RPC failure propagates (no silent fallback)", err?.message === "rpc down");
let err2; try { await m.finalizeLegacyTransaction({ getLatestBlockhash: async () => ({}) }, legacyTx(), payer); } catch (e) { err2 = e; }
check("empty blockhash response is rejected", /no recent blockhash/.test(err2?.message || ""));
const c4 = conn(); const stale = legacyTx(); stale.recentBlockhash = "STALE"; stale.feePayer = payer;
await m.finalizeLegacyTransaction(c4, stale, payer, { force: true });
check("force: replaces a stale blockhash with a fresh one (one RPC call)", stale.recentBlockhash === "BH1" && c4.calls === 1);
const c5 = conn(); const v = { version: 0, message: { recentBlockhash: "V" } };
await m.finalizeLegacyTransaction(c5, v, payer, { force: true });
check("force never touches a VersionedTransaction", c5.calls === 0 && v.message.recentBlockhash === "V");
console.log(`legacy tx finalization (mocked; not a Phantom/Devnet test): ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
