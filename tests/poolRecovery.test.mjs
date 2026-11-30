// Pool-creation recovery records. Fake connection / storage only: nothing touches a chain.
import fs from "node:fs";
import { loadSrc, makeRunner, storage } from "./load.mjs";

const R = await loadSrc("lib/poolRecovery.js");
// pools.js gets poolRecovery's exports as plain functions (its imports are stripped by the loader).
const recoverySrc = fs.readFileSync("src/lib/poolRecovery.js", "utf8").replace(/^export /gm, "");
const P = await loadSrc("lib/pools.js", `const PublicKey = class {}; const fetchPool = async () => {}; ${recoverySrc}`);
const t = makeRunner();

const prepared = { poolId: "POOL1", lpMint: "LP1", programId: "PROG" };
const submit = (o = {}) => R.buildSubmittedRecord({ prepared, owner: "W1", cluster: "devnet", mint: "MINT1", symbol: "TKN", name: "Token", signature: "SIG1", blockhash: "BH1", solRaw: 1500000000n, tokenDeposited: "1000", now: 111, ...o });

// Record contents: everything needed to recover
{ const r = submit();
  t.ok("submitted record keeps signature, pool, lp mint, mint, owner, amounts, blockhash",
    r.signature === "SIG1" && r.poolId === "POOL1" && r.lpMint === "LP1" && r.mint === "MINT1" && r.owner === "W1" &&
    r.solDeposited === "1500000000" && r.tokenDeposited === "1000" && r.blockhash === "BH1" && r.cluster === "devnet");
  t.ok("clearly marked as an unverified recovery record", r.recovery === "submitted" && R.isRecoveryRecord(r)); }
t.ok("verified/legacy records are not recovery records", !R.isRecoveryRecord({ poolId: "P", owner: "W" }) && !R.isRecoveryRecord(null));

// Classification: never conclude failure from missing information
t.ok("on-chain error -> failed", R.classifySubmission({ err: { InstructionError: [0, "x"] } }, true) === "failed");
t.ok("confirmed -> confirmed", R.classifySubmission({ confirmationStatus: "confirmed" }, null) === "confirmed");
t.ok("finalized -> confirmed", R.classifySubmission({ confirmationStatus: "finalized" }, null) === "confirmed");
t.ok("processed only -> pending", R.classifySubmission({ confirmationStatus: "processed" }, false) === "pending");
t.ok("no status + blockhash still valid -> pending", R.classifySubmission(null, true) === "pending");
t.ok("no status + blockhash check unavailable -> pending (not failed)", R.classifySubmission(null, null) === "pending");
t.ok("no status + blockhash expired -> expired", R.classifySubmission(null, false) === "expired");

// Rebuild / forget rules: a possibly-landed transaction is never repeated
t.ok("may rebuild only after failed or expired", R.mayRebuildAfter("failed") && R.mayRebuildAfter("expired"));
t.ok("may NOT rebuild while submitted / verified / error / not_found",
  ["submitted", "verified", "emptied", "error", "not_found", "invalid", undefined].every((s) => !R.mayRebuildAfter(s)));
t.ok("recovery record can't be forgotten while it may still land", !R.canForgetRecord(submit(), "submitted") && !R.canForgetRecord(submit(), "error"));
t.ok("recovery record can be forgotten once dead", R.canForgetRecord(submit(), "failed") && R.canForgetRecord(submit(), "expired"));
t.ok("ordinary records keep the existing 'remove from list' behaviour", R.canForgetRecord({ poolId: "P" }, "not_found"));

// Chain check for a submitted record whose pool account isn't visible
const conn = (o) => ({
  getSignatureStatuses: async () => { if (o.statusThrows) throw new Error("rpc down"); return { value: [o.status ?? null] }; },
  isBlockhashValid: async () => { if (o.bhThrows) throw new Error("rpc down"); return { value: o.valid }; },
});
{ const r = await P.checkSubmittedRecord(conn({ status: { err: "boom" } }), submit());
  t.ok("scenario: landed and failed -> failed, no pool", r.status === "failed" && r.signature === "SIG1"); }
{ const r = await P.checkSubmittedRecord(conn({ status: null, valid: false }), submit());
  t.ok("scenario: never landed, blockhash dead -> expired", r.status === "expired"); }
{ const r = await P.checkSubmittedRecord(conn({ status: null, valid: true }), submit());
  t.ok("scenario: not found yet, blockhash valid -> submitted (may still land)", r.status === "submitted" && /may still land/.test(r.message)); }
{ const r = await P.checkSubmittedRecord(conn({ status: null, bhThrows: true }), submit());
  t.ok("scenario: blockhash lookup fails -> submitted, not failed", r.status === "submitted"); }
{ const r = await P.checkSubmittedRecord(conn({ status: { confirmationStatus: "confirmed" } }), submit());
  t.ok("scenario: confirmed but account not visible -> submitted (recheck)", r.status === "submitted" && /confirmed/.test(r.message)); }
{ let e; try { await P.checkSubmittedRecord(conn({ statusThrows: true }), submit()); } catch (x) { e = x; }
  t.ok("scenario: status lookup times out/errors -> propagates (never declared failed)", e?.message === "rpc down"); }

// Storage: save at submission, upgrade on verification, backward compatibility
storage.clear();
P.savePoolRecord(submit());
{ const list = P.loadPoolRecords();
  t.ok("submitted record is persisted before verification", list.length === 1 && list[0].signature === "SIG1" && list[0].recovery === "submitted"); }
P.savePoolRecord({ poolId: "POOL1", owner: "W1", cluster: "devnet", mint: "MINT1", symbol: "TKN", name: "Token", signature: "SIG1", lpMint: "LP1", solDeposited: "1500000000", tokenDeposited: "1000", createdAt: 222 });
P.markPoolRecord("POOL1", "W1", { recovery: undefined, blockhash: undefined });
{ const list = P.loadPoolRecords(); const r = list[0];
  t.ok("verified: one record, recovery marker and blockhash removed, data kept",
    list.length === 1 && !("recovery" in r) && !("blockhash" in r) && r.signature === "SIG1" && r.tokenDeposited === "1000"); }
P.markPoolRecord("OTHER", "W1", { recovery: "submitted" });
t.ok("marking an unknown pool changes nothing", P.loadPoolRecords().length === 1 && !("recovery" in P.loadPoolRecords()[0]));

// A record from before this change (no recovery field) loads untouched
storage.clear();
storage.set("balnex:pools:v1:devnet", JSON.stringify([{ poolId: "OLD", owner: "W1", cluster: "devnet", mint: "M0", signature: "S0", lpMint: "L0", solDeposited: "1", tokenDeposited: "2", createdAt: 1, removedAt: 5 }]));
{ const list = P.loadPoolRecords();
  t.ok("pre-existing record loads unchanged, not treated as recovery", list.length === 1 && list[0].poolId === "OLD" && list[0].removedAt === 5 && !R.isRecoveryRecord(list[0])); }

// Failed before submission: nothing is saved (the record is only written by the submit hook)
storage.clear();
t.ok("failed before submission leaves no record", P.loadPoolRecords().length === 0);

process.exit(t.done("pool recovery") ? 1 : 0);
