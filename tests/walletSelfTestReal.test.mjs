// Real @solana/web3.js (not fakes): proves the three diagnostic messages compile to genuinely different messages, that the
// lookup-table one really contains an address-table lookup resolving an account from the given table, and that the harmless
// guard accepts them. Uses a SYNTHETIC lookup table (no network): it proves compilation, not what Phantom does with it.
// Skipped (printed as SKIPPED) when @solana/web3.js isn't fully installed; CI (npm ci) runs it.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
let W3;
try {
  W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
} catch {
  console.log("SKIPPED walletSelfTestReal: @solana/web3.js is not fully installed here (CI runs it)");
  process.exit(0);
}
const { Keypair, PublicKey, AddressLookupTableAccount } = W3;
const prelude = `import { createRequire } from "node:module";
const __W = createRequire(${JSON.stringify(process.cwd() + "/package.json")})("@solana/web3.js");
const { SystemProgram, TransactionMessage, VersionedTransaction } = __W;
const assertExpectedNetwork = async () => {};
const isUserRejection = () => false;`;
const S = await loadSrc("lib/walletSelfTest.js", prelude);

const wallet = Keypair.generate();
const tableKey = new PublicKey("EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq");
const addrs = [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
const table = new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: addrs } });
const spy = [];
const conn = {
  getGenesisHash: async () => "g",
  getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
  isBlockhashValid: async () => ({ value: true }),
  getAddressLookupTable: async () => ({ value: table }),
  rpcEndpoint: "https://rpc.example.test/path?key=SECRET",
  getSlot: async () => 1, getVersion: async () => ({ "solana-core": "x" }),
  // addrs[0] plays the SDK table's first entry (a program); addrs[1], addrs[2] are ordinary accounts.
  getMultipleAccountsInfo: async (keys) => keys.map((k) => ({ executable: k.equals(addrs[0]), owner: Keypair.generate().publicKey })),
  sendRawTransaction: () => spy.push("sendRaw"), sendTransaction: () => spy.push("send"), simulateTransaction: () => spy.push("sim"),
};
const seen = [];
const signTransaction = async (tx) => { seen.push(tx); tx.sign([wallet]); return tx; };
const r = await S.runWalletSelfTest({ connection: conn, publicKey: wallet.publicKey, signTransaction, cluster: "devnet", lookupTable: tableKey });

t.ok("real web3.js: all five tests signed", r.ok && r.tests.map((x) => x.result).join() === "signed,signed,signed,signed,signed", JSON.stringify(r.tests.map((x) => [x.format, x.result, x.message])));
t.ok("real web3.js: nothing was sent, simulated or broadcast", spy.length === 0);
const [legacy, v0, alt, ord, ctl] = seen;
t.ok("versions are legacy, 0, 0", legacy.version === "legacy" && v0.version === 0 && alt.version === 0);
t.ok("legacy and plain V0 have NO address-table lookups", (legacy.message.addressTableLookups || []).length === 0 && v0.message.addressTableLookups.length === 0);
const lk = alt.message.addressTableLookups;
t.ok("V0 with table has exactly one address-table lookup, for the Devnet table address", lk.length === 1 && lk[0].accountKey.toBase58() === "EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq");
t.ok("that lookup resolves one read-only account (table index 0) and no writable ones", lk[0].readonlyIndexes.join() === "0" && lk[0].writableIndexes.length === 0);
t.ok("the account resolved from the table is table address[0], and it is NOT in the static keys", r.tests[2].lookupAccount === addrs[0].toBase58() && !alt.message.staticAccountKeys.some((k) => k.equals(addrs[0])) && alt.message.staticAccountKeys.length === 2);
t.ok("the report records the lookup table, resolved account and compiled lookups for the phone run", r.tests[2].lookupTable === tableKey.toBase58() && r.tests[2].compiled.lookups[0].table === tableKey.toBase58() && r.tests[2].compiled.lookups[0].readonlyIndexes.join() === "0");
const lo = ord.message.addressTableLookups;
t.ok("the ordinary test has one lookup into the same table, read-only, at index 1 (addrs[1], not the program)", lo.length === 1 && lo[0].accountKey.equals(tableKey) && lo[0].readonlyIndexes.join() === "1" && lo[0].writableIndexes.length === 0 && r.tests[3].lookupAccount === addrs[1].toBase58() && r.tests[3].lookupAccountExecutable === false);
t.ok("the ordinary test's account is not in the static keys either", !ord.message.staticAccountKeys.some((k) => k.equals(addrs[1])) && ord.message.staticAccountKeys.length === 2);
t.ok("real web3.js probe: origin only, cluster fields and table facts present", r.probe.rpcOrigin === "https://rpc.example.test" && r.probe.lookupTable.addressCount === 3 && r.probe.lookupTable.first10[0].executable === true && r.probe.lookupTable.first10[1].executable === false && !JSON.stringify(r).includes("SECRET"));
t.ok("control (real web3.js): V0, NO lookups, 3 static keys holding the wallet, System program and the same ordinary account as the ordinary ALT test", ctl.version === 0 && ctl.message.addressTableLookups.length === 0 && ctl.message.staticAccountKeys.length === 3 && ctl.message.staticAccountKeys.some((k) => k.equals(addrs[1])) && ctl.message.staticAccountKeys[0].equals(wallet.publicKey) && r.tests[4].extraAccount === addrs[1].toBase58());
t.ok("control: the extra account is read-only (2 read-only unsigned keys: System program + the extra account)", ctl.message.header.numReadonlyUnsignedAccounts === 2 && ctl.message.header.numReadonlySignedAccounts === 0);
const ser = (tx) => Buffer.from(tx.message.serialize()).toString("hex");
t.ok("the five compiled messages are genuinely different (bytes differ pairwise)", new Set([ser(legacy), ser(v0), ser(alt), ser(ord), ser(ctl)]).size === 5);
t.ok("legacy has no version prefix; V0 messages start with 0x80; ALT message is the longest", legacy.message.serialize()[0] !== 0x80 && v0.message.serialize()[0] === 0x80 && alt.message.serialize()[0] === 0x80 && alt.message.serialize().length > v0.message.serialize().length && ord.message.serialize()[0] === 0x80);
t.ok("every message has the wallet as sole signer and fee payer", seen.every((x) => x.message.header.numRequiredSignatures === 1 && x.message.staticAccountKeys[0].equals(wallet.publicKey)));
t.ok("a tampered real message (5 lamports) is refused by the guard", (() => { const ix = W3.SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: wallet.publicKey, lamports: 5 }); const m = new W3.TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [ix] }); try { S.assertHarmless(new W3.VersionedTransaction(m.compileToV0Message()), wallet.publicKey, "v0", tableKey); return false; } catch (e) { return e.blocked === true; } })());
console.log(JSON.stringify(r.tests[2].compiled));
process.exit(t.done("walletSelfTest (REAL @solana/web3.js, synthetic lookup table)") ? 1 : 0);
