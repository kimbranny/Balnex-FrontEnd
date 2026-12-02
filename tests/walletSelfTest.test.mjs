// Wallet self-test with a FAKE wallet and connection (no Phantom, no chain). Proves the logic: signing
// only, honest reporting of rejection / failure / empty signatures. Not proof of Phantom behaviour.
import { loadSrc, makeRunner } from "./load.mjs";
import fs from "node:fs";
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const prelude = tokenSrc.replace("${CLUSTER}", "devnet") + `
const assertExpectedNetwork = async (c) => { if (c.wrongNet) throw new Error("wrong cluster. Nothing was sent."); };
const SystemProgram = { transfer: (a) => ({ ...a, keys: [] }) };
const TransactionMessage = class { constructor(o) { this.o = o; } compileToV0Message(alts) { return { kind: alts ? "v0-alt" : "v0", keys: [this.o.payerKey], addressTableLookups: alts && alts[0] ? [{}] : undefined, extraKeys: this.o.instructions[0].keys.length }; } compileToLegacyMessage() { return { kind: "legacy", keys: [this.o.payerKey] }; } };
const VersionedTransaction = class { constructor(m) { this.message = { ...m, staticAccountKeys: m.keys }; this.signatures = [new Uint8Array(64)]; } };`;
const W = await loadSrc("lib/walletSelfTest.js", prelude);
const t = makeRunner();
const pk = { toBase58: () => "WALLET" };
const TABLE = { toBase58: () => "ALT" };
const conn = (o = {}) => ({ getAddressLookupTable: async () => ({ value: o.noTable ? null : { state: { addresses: [{ toBase58: () => "ADDR0" }] } } }), wrongNet: o.wrongNet, sent: 0, getLatestBlockhash: async () => { if (o.rpcDown) throw new Error("rpc down"); return { blockhash: "BH" }; }, sendRawTransaction() { this.sent++; }, sendTransaction() { this.sent++; } });
const signer = (behave) => { const calls = []; const fn = async (tx) => { calls.push(tx.message.kind); return behave(tx, calls.length); }; fn.calls = calls; return fn; };
const good = (tx) => { tx.signatures[0] = new Uint8Array(64).fill(5); return tx; };

{ const c = conn(), s = signer(good); const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, cluster: "devnet" });
  t.ok("both formats sign: legacy then v0, summary says wallet can sign both", r.ok && s.calls.join() === "legacy,v0" && r.tests.every((x) => x.result === "signed") && /Legacy and V0 signed/.test(r.summary));
  t.ok("never broadcasts", c.sent === 0); }
{ const s = signer((tx, n) => { if (n === 2) throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("legacy ok + v0 -32603 reported as v0 failure with the code", r.tests[1].result === "failed" && r.tests[1].code === -32603 && /V0 format itself/.test(r.summary)); }
{ const s = signer(() => { throw Object.assign(new Error("Unexpected error"), { code: -32603 }); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("both fail -> neither-format message, no false success", r.tests.every((x) => x.result === "failed") && /Neither format/.test(r.summary)); }
{ const s = signer(() => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("cancel: reported as rejected, test incomplete, v0 not requested", r.tests.length === 1 && r.tests[0].result === "rejected" && s.calls.length === 1 && /incomplete/.test(r.summary)); }
{ const s = signer((tx) => tx); // resolves but leaves an all-zero signature
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("resolved but unsigned transaction is NOT reported as success", r.tests.every((x) => x.result === "failed" && /valid signature/.test(x.message))); }
{ const s = signer(() => undefined);
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("wallet returning nothing is a failure", r.tests.every((x) => x.result === "failed")); }
{ const s = signer(good); const r = await W.runWalletSelfTest({ connection: conn({ rpcDown: true }), publicKey: pk, signTransaction: s });
  t.ok("RPC failure building the test is a failure, wallet never asked", r.tests.every((x) => x.result === "failed") && s.calls.length === 0); }
{ const s = signer(good); const r = await W.runWalletSelfTest({ connection: conn({ wrongNet: true }), publicKey: pk, signTransaction: s });
  t.ok("wrong cluster: test does not run, wallet never asked", !r.ok && s.calls.length === 0); }
{ const r1 = await W.runWalletSelfTest({ connection: conn(), publicKey: null, signTransaction: signer(good) });
  const r2 = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: undefined });
  t.ok("disconnected / no signTransaction: does not run and says so", !r1.ok && /connected/.test(r1.reason) && !r2.ok && /signing/.test(r2.reason)); }
t.ok("source never references any send API", !/sendRawTransaction|sendTransaction|sendAndConfirm/.test(fs.readFileSync("src/lib/walletSelfTest.js", "utf8").replace(/\/\/.*$/gm, "").replace(/sendTransaction\/sendRawTransaction/g, "")));
{ const s = signer(good); const c = conn();
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("with a lookup table: third test signs a V0 message that really uses it", s.calls.join() === "legacy,v0,v0-alt" && r.tests[2].result === "signed" && r.tests[2].lookupTable === "ALT" && /lookup table all signed/.test(r.summary));
  t.ok("lookup-table test still never broadcasts", c.sent === 0); }
{ const s = signer((tx, n) => { if (n === 3) throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("only the lookup-table test fails -> pinpointed as the table", r.tests[2].result === "failed" && r.tests[2].code === -32603 && /with the lookup table failed/.test(r.summary)); }
{ const s = signer(good); const r = await W.runWalletSelfTest({ connection: conn({ noTable: true }), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("table missing on this connection: skipped honestly, wallet not asked a third time", r.tests[2].result === "skipped" && s.calls.length === 2 && /could not be built/.test(r.summary)); }
{ const s = signer((tx, n) => { if (n === 1) throw Object.assign(new Error("User rejected the request."), { code: 4001 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("cancel on the first prompt: no further prompts, including the table test", r.tests.length === 1 && s.calls.length === 1); }
process.exit(t.done("walletSelfTest (fake wallet)") ? 1 : 0);
