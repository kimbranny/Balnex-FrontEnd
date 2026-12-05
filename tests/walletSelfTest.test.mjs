// Wallet self-test with a FAKE wallet and connection (no Phantom, no chain). Proves the logic: signing
// only, honest reporting of rejection / failure / empty signatures. Not proof of Phantom behaviour.
import { loadSrc, makeRunner } from "./load.mjs";
import fs from "node:fs";
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const b58 = (s) => ({ toBase58: () => s });
const prelude = tokenSrc.replace("${CLUSTER}", "devnet") + `
const assertExpectedNetwork = async (c) => { await c.getGenesisHash(); if (c.wrongNet) throw new Error("wrong cluster. Nothing was sent."); };
export const SystemProgram = {
  programId: { toBase58: () => "11111111111111111111111111111111" },
  transfer: ({ fromPubkey, toPubkey, lamports }) => {
    const data = new Uint8Array(12); data[0] = 2; new DataView(data.buffer).setBigUint64(4, BigInt(globalThis.__lamports ?? lamports), true);
    return { programId: SystemProgram.programId, keys: [{ pubkey: fromPubkey, isSigner: true, isWritable: true }, { pubkey: globalThis.__dest ?? toPubkey, isSigner: false, isWritable: true }], data };
  },
};
// Same shape as @solana/web3.js compiled messages: staticAccountKeys, compiledInstructions, header, addressTableLookups.
export class TransactionMessage {
  constructor(o) { this.o = o; }
  compile(alts) {
    const staticKeys = [this.o.payerKey], compiled = [], lookupsRO = [];
    for (const ix of this.o.instructions) {
      const idx = [];
      for (const k of ix.keys) {
        const s = k.pubkey.toBase58();
        const at = staticKeys.findIndex((x) => x.toBase58() === s);
        if (at >= 0) { idx.push(at); continue; }
        const addrs = alts ? alts[0].state.addresses.map((a) => a.toBase58()) : [];
        if (alts && !k.isSigner && !k.isWritable && addrs.includes(s)) { lookupsRO.push(addrs.indexOf(s)); idx.push(-lookupsRO.length); continue; }
        staticKeys.push(k.pubkey); idx.push(staticKeys.length - 1);
      }
      compiled.push({ ix, idx });
    }
    const programs = [];
    for (const { ix } of compiled) if (!staticKeys.some((x) => x.toBase58() === ix.programId.toBase58())) staticKeys.push(ix.programId);
    const n = staticKeys.length;
    return {
      version: alts ? 0 : "legacy",
      header: { numRequiredSignatures: 1 },
      staticAccountKeys: staticKeys,
      compiledInstructions: compiled.map(({ ix, idx }) => ({ programIdIndex: staticKeys.findIndex((x) => x.toBase58() === ix.programId.toBase58()), accountKeyIndexes: idx.map((i) => (i >= 0 ? i : n - 1 - i)), data: ix.data })),
      addressTableLookups: lookupsRO.length ? [{ accountKey: alts[0].key, writableIndexes: [], readonlyIndexes: lookupsRO }] : [],
    };
  }
  compileToLegacyMessage() { return { ...this.compile(), version: "legacy" }; }
  compileToV0Message(alts) { return { ...this.compile(alts || null), version: 0 }; }
}
export class VersionedTransaction { constructor(m) { this.message = m; this.version = m.version; this.signatures = [new Uint8Array(64)]; } }`;
const W = await loadSrc("lib/walletSelfTest.js", prelude);
const t = makeRunner();
const pk = b58("WALLET");
const TABLE = b58("ALT");
const ADDR0 = b58("ADDR0"); // a PROGRAM account (executable), like the SDK table's first entry
const ADDR1 = b58("ADDR1"); // an ordinary account
const SENDERS = ["sendRawTransaction", "sendTransaction", "sendEncodedTransaction", "simulateTransaction", "sendAndConfirmTransaction", "requestAirdrop", "confirmTransaction", "getBalance"];
const conn = (o = {}) => {
  const c = {
    rpcLog: [], sent: 0, wrongNet: o.wrongNet, staleTimes: o.staleTimes || 0,
    rpcEndpoint: o.endpoint || "https://rpc.example.test/SECRET_KEY_123?api-key=SECRET",
    getGenesisHash: async () => { c.rpcLog.push("getGenesisHash"); return o.genesis || "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"; },
    getSlot: async () => { c.rpcLog.push("getSlot"); return 777; },
    getVersion: async () => { c.rpcLog.push("getVersion"); return { "solana-core": "2.3.1" }; },
    getMultipleAccountsInfo: async (keys) => { c.rpcLog.push("getMultipleAccountsInfo"); if (o.noAccounts) throw new Error("rpc"); return keys.map((k) => (k.toBase58() === "ADDR0" ? { executable: true, owner: b58("BPFLoader") } : o.onlyPrograms ? { executable: true, owner: b58("BPFLoader") } : { executable: false, owner: b58("Sysvar1111") })); },
    getAddressLookupTable: async () => ({ value: o.noTable ? null : { key: TABLE, state: { addresses: [ADDR0, ADDR1], deactivationSlot: BigInt("18446744073709551615") } } }),
    getLatestBlockhash: async () => { c.rpcLog.push("getLatestBlockhash"); if (o.rpcDown) throw new Error("rpc down"); return { blockhash: "BH" + c.rpcLog.filter((x) => x === "getLatestBlockhash").length, lastValidBlockHeight: 123 }; },
    isBlockhashValid: async () => { c.rpcLog.push("isBlockhashValid"); if (c.staleTimes > 0) { c.staleTimes--; return { value: false }; } return { value: true }; },
  };
  for (const m of SENDERS) c[m] = () => { c.sent++; c.rpcLog.push("SENT:" + m); };
  return c;
};
const kindOf = (tx) => (tx.version === "legacy" ? "legacy" : tx.message.addressTableLookups.length ? (tx.message.addressTableLookups[0].readonlyIndexes[0] === 0 ? "v0-alt" : "v0-alt-ordinary") : tx.message.staticAccountKeys.length === 3 ? "v0-extra-static" : "v0");
const signer = (behave) => { const calls = [], txs = []; const fn = async (tx) => { calls.push(kindOf(tx)); txs.push(tx); return behave(tx, calls.length); }; fn.calls = calls; fn.txs = txs; return fn; };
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
{ const s = signer(good); const c = conn();
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("with a lookup table: third test signs a V0 message that really uses it", s.calls.join() === "legacy,v0,v0-alt,v0-alt-ordinary,v0-extra-static" && r.tests[2].result === "signed" && r.tests[2].lookupTable === "ALT" && /lookup table all signed/.test(r.summary));
  t.ok("lookup-table test still never broadcasts", c.sent === 0); }
{ const s = signer((tx, n) => { if (n === 3) throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("only the lookup-table test fails -> pinpointed as the table", r.tests[2].result === "failed" && r.tests[2].code === -32603 && /with the lookup table failed/.test(r.summary)); }
{ const s = signer(good); const r = await W.runWalletSelfTest({ connection: conn({ noTable: true }), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("table missing on this connection: skipped honestly, wallet not asked a third time", r.tests[2].result === "skipped" && s.calls.length === 2 && /could not be built/.test(r.summary)); }
{ const s = signer((tx, n) => { if (n === 1) throw Object.assign(new Error("User rejected the request."), { code: 4001 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("cancel on the first prompt: no further prompts, including the table test", r.tests.length === 1 && s.calls.length === 1); }

// ---------- Batch 16: the diagnostic cannot submit, and only ever asks the wallet to sign a harmless message ----------
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const selfSrc = strip(fs.readFileSync("src/lib/walletSelfTest.js", "utf8"));
t.ok("source has no send/simulate/airdrop/confirm API call anywhere", !/\.(sendRawTransaction|sendTransaction|sendEncodedTransaction|signAndSendTransaction|sendAndConfirm\w*|simulateTransaction|requestAirdrop|confirmTransaction)\b/.test(selfSrc) && !/signAndSend/.test(selfSrc));
t.ok("source never imports the real send/sign pipeline (txRunner / signSendConfirm)", !/txRunner|signSendConfirm/.test(selfSrc));
t.ok("the RPC allow-list is exactly seven read-only lookups", W.ALLOWED_RPC_METHODS.join() === "getLatestBlockhash,isBlockhashValid,getAddressLookupTable,getGenesisHash,getSlot,getVersion,getMultipleAccountsInfo" && !W.ALLOWED_RPC_METHODS.some((m) => /send|simulate|airdrop|confirm|balance/i.test(m)));
{ const liq = strip(fs.readFileSync("src/pages/Liquidity.jsx", "utf8"));
  const calls = [...liq.matchAll(/runWalletSelfTest\(\{([^}]*)\}\)/g)];
  t.ok("the only call site hands over connection, publicKey, signTransaction, cluster and lookupTable: no send function", calls.length === 1 && calls[0][1].split(",").map((x) => x.trim()).filter(Boolean).join("|") === "connection|publicKey|signTransaction|cluster: CLUSTER|lookupTable");
  const users = fs.readdirSync("src", { recursive: true }).filter((f) => /\.(jsx?)$/.test(f) && /runWalletSelfTest/.test(fs.readFileSync(`src/${f}`, "utf8"))).map((f) => f.replace(/\\/g, "/")).sort();
  t.ok("runWalletSelfTest is used only by the Liquidity page (and defined in its own file)", users.join() === "lib/walletSelfTest.js,pages/Liquidity.jsx", users.join()); }

// restrictConnection: only the four reads pass; every send/simulate/other method throws and never reaches the real object
{ const c = conn(); const r = W.restrictConnection(c);
  const blocked = [];
  for (const m of SENDERS) { try { r[m]({}); blocked.push(false); } catch (e) { blocked.push(/Blocked/.test(e.message)); } }
  t.ok("send/simulate/airdrop/confirm/balance calls through the restricted connection throw 'Blocked'", blocked.every(Boolean) && c.sent === 0, JSON.stringify(blocked));
  t.ok("allowed reads still work and keep their connection context", (await r.getGenesisHash()).startsWith("EtWT") && (await r.getLatestBlockhash("confirmed")).blockhash.startsWith("BH") && (await r.isBlockhashValid("x")).value === true); }

// Whole run with a connection full of send spies: nothing is ever called, and the RPC calls used are all allow-listed
{ const c = conn(), s = signer(good);
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, cluster: "devnet", lookupTable: TABLE });
  t.ok("full 3-test run: zero send/simulate calls on the connection", r.ok && c.sent === 0 && !c.rpcLog.some((x) => x.startsWith("SENT:")), c.rpcLog.join());
  t.ok("full 3-test run: every RPC call was an allow-listed read", c.rpcLog.every((x) => W.ALLOWED_RPC_METHODS.includes(x)), c.rpcLog.join());
  t.ok("the wallet was asked with signTransaction only, in order legacy, v0, v0-alt, v0-alt-ordinary, v0-extra-static", s.calls.join() === "legacy,v0,v0-alt,v0-alt-ordinary,v0-extra-static" && r.tests.every((x) => x.method === "signTransaction"));
  t.ok("each test used its own fresh, network-confirmed blockhash and the wallet as fee payer", new Set(r.tests.map((x) => x.blockhash)).size === 5 && r.tests.every((x) => x.blockhashValid === true && x.lastValidBlockHeight === 123) && s.txs.every((tx) => tx.message.staticAccountKeys[0].toBase58() === "WALLET"));
  t.ok("every message handed to the wallet is the harmless one (checked field says so)", r.tests.every((x) => /^1 System transfer of 1 lamport, wallet to itself/.test(x.checked)));
  t.ok("the signed transactions are discarded: nothing signed is kept in the result", !/signatures|serialize|"signed":/.test(JSON.stringify(r).replace(/"result":"signed"/g, "")) && !JSON.stringify(r).includes("5,5,5"));
  t.ok("the report records environment and a timestamp for the phone run", "environment" in r && /^\d{4}-\d\d-\d\dT/.test(r.generatedAt)); }

// Stale blockhash handling
{ const c = conn({ staleTimes: 1 }), s = signer(good);
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s });
  t.ok("a blockhash the network calls invalid is replaced before the wallet is asked", r.tests[0].result === "signed" && r.tests[0].blockhash === "BH2" && r.tests[0].blockhashValid === true); }
{ const c = conn({ staleTimes: 99 }), s = signer(good);
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s });
  t.ok("if no valid blockhash can be had, the wallet is not asked", r.tests.every((x) => x.result === "failed" && /invalid twice/.test(x.message)) && s.calls.length === 0 && c.sent === 0); }

// Independent results, exact error capture
{ const err = Object.assign(new Error("Unexpected error"), { name: "WalletSignTransactionError", code: -32603, error: { code: -32603, message: "Unexpected error", data: { origin: "phantom" } } });
  const s = signer((tx, n) => { if (n === 1) throw err; return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("a failing legacy test does not stop v0 and v0-alt: all five are asked and recorded independently", s.calls.join() === "legacy,v0,v0-alt,v0-alt-ordinary,v0-extra-static" && r.tests.map((x) => x.result).join() === "failed,signed,signed,signed,signed");
  const f = r.tests[0];
  t.ok("exact wallet error captured: code, message, name and the raw nested error", f.code === -32603 && f.message === "Unexpected error" && f.errorName === "WalletSignTransactionError" && /"code":-32603/.test(f.raw) && /"origin":"phantom"/.test(f.raw)); }
{ const huge = Object.assign(new Error("x"), { code: -32603, error: { blob: "y".repeat(5000) } });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: signer(() => { throw huge; }) });
  t.ok("a huge wallet error is cut down so the report stays readable", r.tests[0].raw.length <= 705); }
{ const circ = Object.assign(new Error("loop"), { code: -32603 }); circ.error = circ;
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: signer(() => { throw circ; }) });
  t.ok("a circular wallet error object doesn't crash the report", r.ok && r.tests[0].code === -32603); }

// Safety guard: if the message is ever anything but the harmless transfer, the wallet is NOT asked
{ globalThis.__lamports = 5000;
  const s = signer(good); const c = conn();
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, lookupTable: TABLE });
  t.ok("a transfer of more than 1 lamport is refused before the wallet is asked", s.calls.length === 0 && r.tests.every((x) => x.result === "refused" && /exactly 1 lamport/.test(x.message)) && /safety check/i.test(r.summary) && c.sent === 0);
  delete globalThis.__lamports; }
{ globalThis.__dest = b58("SOMEONE_ELSE");
  const s = signer(good);
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s });
  t.ok("a transfer to anyone other than the wallet itself is refused before the wallet is asked", s.calls.length === 0 && r.tests.every((x) => x.result === "refused"));
  delete globalThis.__dest; }
{ const mk = (format, lamports = 1) => { const ix = W.SystemProgram.transfer({ fromPubkey: pk, toPubkey: pk, lamports }); const m = new W.TransactionMessage({ payerKey: pk, recentBlockhash: "BH", instructions: [ix] }); return new W.VersionedTransaction(format === "legacy" ? m.compileToLegacyMessage() : m.compileToV0Message()); };
  const refuses = (tx, format = "v0") => { try { W.assertHarmless(tx, pk, format, TABLE); return false; } catch (e) { return e.blocked === true; } };
  t.ok("assertHarmless accepts the legacy and v0 test messages", !refuses(mk("legacy"), "legacy") && !refuses(mk("v0"), "v0"));
  t.ok("assertHarmless refuses: wrong version for the test", refuses(mk("v0"), "legacy") && refuses(mk("legacy"), "v0"));
  const withIx = (extra) => { const tx = mk("v0"); tx.message.compiledInstructions.push(extra); return tx; };
  t.ok("assertHarmless refuses a second instruction", refuses(withIx({ programIdIndex: 1, accountKeyIndexes: [0, 0], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) })));
  const other = mk("v0"); other.message.staticAccountKeys[1] = b58("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  t.ok("assertHarmless refuses a non-System program (e.g. SPL Token or Raydium)", refuses(other));
  const two = mk("v0"); two.message.header.numRequiredSignatures = 2;
  t.ok("assertHarmless refuses when another signer is required", refuses(two));
  const payer = mk("v0"); payer.message.staticAccountKeys[0] = b58("SOMEONE_ELSE");
  t.ok("assertHarmless refuses a fee payer that isn't the wallet", refuses(payer));
  const extraKey = mk("v0"); extraKey.message.staticAccountKeys.push(b58("EXTRA"));
  t.ok("assertHarmless refuses any extra account in the message", refuses(extraKey));
  const alt = mk("v0"); alt.message.addressTableLookups = [{ accountKey: TABLE, writableIndexes: [], readonlyIndexes: [0] }];
  t.ok("assertHarmless refuses a lookup table in the plain tests", refuses(alt, "v0"));
  const altTx = (w, ro, key = TABLE) => { const ix = W.SystemProgram.transfer({ fromPubkey: pk, toPubkey: pk, lamports: 1 }); ix.keys.push({ pubkey: ADDR0, isSigner: false, isWritable: false }); const m = new W.TransactionMessage({ payerKey: pk, recentBlockhash: "BH", instructions: [ix] }); const tx = new W.VersionedTransaction(m.compileToV0Message([{ key: TABLE, state: { addresses: [ADDR0] } }])); tx.message.addressTableLookups = [{ accountKey: key, writableIndexes: w, readonlyIndexes: ro }]; return tx; };
  t.ok("assertHarmless accepts the lookup-table test message (1 read-only account from the table)", !refuses(altTx([], [0]), "v0-alt"));
  t.ok("assertHarmless refuses a writable table account, a wrong table, or a missing extra account in the lookup-table test", refuses(altTx([0], []), "v0-alt") && refuses(altTx([], [0], b58("OTHER_TABLE")), "v0-alt") && refuses(mk("v0"), "v0-alt")); }

// ---------- Step 1 additions: ordinary-account ALT test and the cluster/RPC probe ----------
{ const c = conn(), s = signer(good);
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, cluster: "devnet", lookupTable: TABLE });
  const [, , a, o] = r.tests;
  t.ok("v0-alt takes table index 0 (a program) and records that; v0-alt-ordinary takes the first NON-program account", a.lookupAccount === "ADDR0" && a.lookupAccountIndex === 0 && o.lookupAccount === "ADDR1" && o.lookupAccountIndex === 1 && o.lookupAccountExecutable === false && o.lookupAccountOwner === "Sysvar1111");
  t.ok("the compiled ordinary test has one read-only lookup at index 1, the old v0-alt at index 0", o.compiled.lookups[0].readonlyIndexes.join() === "1" && a.compiled.lookups[0].readonlyIndexes.join() === "0");
  t.ok("legacy, v0, v0-alt and ordinary all still run in the original order with the original names", r.tests.map((x) => x.format).join() === "legacy,v0,v0-alt,v0-alt-ordinary,v0-extra-static");
  t.ok("all four are sign-only: signTransaction, no sends, only allow-listed reads", r.tests.every((x) => x.method === "signTransaction") && c.sent === 0 && c.rpcLog.every((x) => W.ALLOWED_RPC_METHODS.includes(x)));
  const p = r.probe;
  t.ok("probe reports configured cluster, genesis hash, the cluster it maps to, match, slot and node version", p.configuredCluster === "devnet" && p.genesisCluster === "devnet" && p.matchesConfigured === true && p.slot === 777 && p.solanaCore === "2.3.1" && p.genesisHash.startsWith("EtWT"));
  t.ok("probe reports the table on this RPC: exists, active, 2 addresses, first accounts with executable flags", p.lookupTable.existsOnThisRpc === true && p.lookupTable.deactivated === false && p.lookupTable.addressCount === 2 && p.lookupTable.first10[0].executable === true && p.lookupTable.first10[1].executable === false);
  t.ok("probe shows the RPC origin only: no path, query or API key", p.rpcOrigin === "https://rpc.example.test" && !JSON.stringify(r).includes("SECRET"));
  t.ok("probe says plainly that Phantom's own network can't be read from the page", /Not readable from a web page/.test(p.phantomSide)); }
{ const r = await W.runWalletSelfTest({ connection: conn({ genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }), publicKey: pk, signTransaction: signer(good), cluster: "devnet", lookupTable: TABLE });
  t.ok("probe flags an RPC on a different cluster than configured", r.probe.genesisCluster === "mainnet-beta" && r.probe.matchesConfigured === false); }
{ const r = await W.runWalletSelfTest({ connection: conn({ noAccounts: true }), publicKey: pk, signTransaction: signer(good), cluster: "devnet", lookupTable: TABLE });
  t.ok("if the table's accounts can't be read, the probe records it and the ordinary test is skipped honestly (others still run)", r.ok && r.tests[3].result === "skipped" && r.tests.slice(0, 3).every((x) => x.result === "signed")); }
{ const s = signer(good);
  const r = await W.runWalletSelfTest({ connection: conn({ onlyPrograms: true }), publicKey: pk, signTransaction: s, cluster: "devnet", lookupTable: TABLE });
  t.ok("a table with only program accounts: ordinary test skipped, wallet NOT asked for it", r.tests[3].result === "skipped" && s.calls.join() === "legacy,v0,v0-alt" && /No ordinary/.test(r.tests[3].message)); }
{ const f = (alt, ord) => signer((tx) => { const k = kindOf(tx); if ((k === "v0-alt" && alt === "fail") || (k === "v0-alt-ordinary" && ord === "fail")) throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const run = (alt, ord) => W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: f(alt, ord), cluster: "devnet", lookupTable: TABLE });
  const both = await run("fail", "fail");
  t.ok("both ALT tests fail -> program account ruled out, table/network/ALT-in-general remain", both.tests.map((x) => x.result).join() === "signed,signed,failed,failed,signed" && /including the one with an ordinary account/.test(both.summary) && both.tests[3].code === -32603);
  const progOnly = await run("fail", "ok");
  t.ok("program-account test fails but ordinary signs -> summary points at the program account", /program account in the table is what Phantom rejects/.test(progOnly.summary));
  const ordOnly = await run("ok", "fail");
  t.ok("an unexpected pattern is reported as such, not explained away", /unexpected/i.test(ordOnly.summary)); }
{ // the ordinary test is also guarded by assertHarmless: tampering is refused before the wallet is asked
  globalThis.__lamports = 9; const s = signer(good);
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: s, cluster: "devnet", lookupTable: TABLE });
  t.ok("tampered 4-test run: the wallet is asked zero times", s.calls.length === 0 && r.tests.length === 5 && r.tests.every((x) => x.result === "refused" || x.result === "skipped"));
  delete globalThis.__lamports; }
t.ok("source: the probe and new test call no send/simulate API and the allow-list has no write method", !/connection\.(send|simulate|requestAirdrop|confirm)/.test(selfSrc) && W.ALLOWED_RPC_METHODS.every((m) => /^get|^is/.test(m)));

// ---------- Control test: same extra account as a plain static key, no lookup table ----------
{ const c = conn(), s = signer(good);
  const r = await W.runWalletSelfTest({ connection: c, publicKey: pk, signTransaction: s, cluster: "devnet", lookupTable: TABLE });
  const k = r.tests[4];
  t.ok("control test uses the same account as the ordinary ALT test, but as a static key with no lookup", k.format === "v0-extra-static" && k.extraAccount === r.tests[3].lookupAccount && k.compiled.lookups.length === 0 && k.compiled.staticAccountKeys === 3 && /no lookup table/.test(k.checked) && k.method === "signTransaction");
  t.ok("control test is sign-only too: no sends, only allow-listed reads", c.sent === 0 && c.rpcLog.every((x) => W.ALLOWED_RPC_METHODS.includes(x))); }
{ const f = signer((tx) => { const kind = kindOf(tx); if (kind !== "legacy" && kind !== "v0") throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: f, cluster: "devnet", lookupTable: TABLE });
  t.ok("control fails too -> summary blames the extra-account shape, not the table", r.tests.map((x) => x.result).join() === "signed,signed,failed,failed,failed" && /NO lookup table\) also failed/.test(r.summary)); }
{ const f = signer((tx) => { const kind = kindOf(tx); if (kind === "v0-alt" || kind === "v0-alt-ordinary") throw Object.assign(new Error("Unexpected error"), { code: -32603 }); return good(tx); });
  const r = await W.runWalletSelfTest({ connection: conn(), publicKey: pk, signTransaction: f, cluster: "devnet", lookupTable: TABLE });
  t.ok("control signs while both ALT tests fail -> summary points at the lookup table", /control \(same extra account, no lookup table\) signed/.test(r.summary)); }
{ const mk = (extra, mutate) => { const ix = W.SystemProgram.transfer({ fromPubkey: pk, toPubkey: pk, lamports: 1 }); ix.keys.push({ pubkey: extra, isSigner: false, isWritable: false }); const m = new W.TransactionMessage({ payerKey: pk, recentBlockhash: "BH", instructions: [ix] }); const tx = new W.VersionedTransaction(m.compileToV0Message()); if (mutate) mutate(tx); return tx; };
  const ok = (tx, e = ADDR1) => { try { W.assertHarmless(tx, pk, "v0-extra-static", TABLE, e); return true; } catch (e2) { return e2.blocked ? false : null; } };
  t.ok("assertHarmless accepts the control message", ok(mk(ADDR1)) === true);
  t.ok("assertHarmless refuses the control message if the expected extra account differs, or none is given", ok(mk(ADDR1), ADDR0) === false && ok(mk(ADDR1), null) === false);
  t.ok("assertHarmless refuses a control message that uses a lookup table", ok(mk(ADDR1, (tx) => { tx.message.addressTableLookups = [{ accountKey: TABLE, writableIndexes: [], readonlyIndexes: [0] }]; })) === false);
  t.ok("assertHarmless refuses an extra account that is the wallet itself", ok(mk(pk), pk) === false); }
process.exit(t.done("walletSelfTest (fake wallet, fake connection)") ? 1 : 0);
