// Proof that the legacy (no lookup table) Create Pool message is the same pool transaction as the V0 one.
// Real @solana/web3.js, NO network. The transaction is rebuilt from the real failure report of 2026-12-05
// (wallet 7SUX5d..., 4 instructions, 13 static + 6 lookup-table accounts, table EFhMuDw1... with the lookup indexes
// writable [34], readonly [29,25,16,32,27]) and must serialize to the 759 bytes that report measured, which validates the
// reconstruction. It is NOT the live Raydium SDK output (the SDK needs RPC) and it proves nothing about Phantom.
// Skipped (printed as SKIPPED) when @solana/web3.js isn't fully installed here; CI (npm ci) runs it.
import { createRequire } from "node:module";
import { makeRunner } from "./load.mjs";

const t = makeRunner();
let W3;
try {
  W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
} catch {
  console.log("SKIPPED poolLegacyReal: @solana/web3.js is not fully installed here (CI runs it)");
  process.exit(0);
}
const { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, Transaction, AddressLookupTableAccount, Keypair } = W3;
const pk = (s) => new PublicKey(s);
const W = pk("7SUX5dgRzwAg6iGaaRwWu3D82zdT3hbeTdv7WYmaiJX8");
const WSOL_ACCT = pk("tQY2Nxvzod52F3N7EgNhU4KzU6dH76zuN947KsJTADi");
const WSOL = pk("So11111111111111111111111111111111111111112");
const RENT = pk("SysvarRent111111111111111111111111111111111");
const AMM_CFG = pk("5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy");
const AUTH = pk("CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq");
const POOL = pk("f9cX1M1YyYcSbVBSmSYiy8Q5Rg9XR9cNYkKBszRXcjc");
const MINT_B = pk("3Ysm2AWPfGqmEtqfUcDQ1dJTm2MWCTSCA9mC5iz6Pntb");
const LP_MINT = pk("E87758WwJVNTTAcDhkJPGHQ2Di3mVqCV9WhH6oHT8HD");
const CREATOR_B = pk("5qmx6MEkvFph2GgSQkWVCvUCNisG5WeDA6PsV17C9iNG");
const CREATOR_LP = pk("4gfKcYkACPy7Zzmaoj4Vjdjy2UTPaaaJzQ28cBwkkdhR");
const VAULT_A = pk("CAUj57W7tJkpRsL4W7eWoj5EvmWfYsZLmt91zsTErdkj");
const VAULT_B = pk("EuWy8Nf65go1pD87Zp2jSVtCLp6PXLnmYxNZhLd7rnPd");
const FEE = pk("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy");
const OBS = pk("8CvyE9RRWNGp1V27zTbc48dk4wtw3UuxeEK7Ehi7SmhE");
const TOKEN = pk("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM = pk("11111111111111111111111111111111");
const CPMM = pk("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
const TABLE_KEY = pk("EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq");
const BLOCKHASH = "ANqUiYedCvWzeeEd5oQcy7cZKE4BnGk4X3wQmNyysakh";

const m = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const data = (n, first) => { const d = Buffer.alloc(n, 7); first.forEach((b, i) => (d[i] = b)); return d; };
const instructions = [
  new TransactionInstruction({ programId: SYSTEM, keys: [m(W, true, true), m(WSOL_ACCT, false, true)], data: data(124, [3, 0, 0, 0]) }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(WSOL_ACCT, false, true), m(WSOL, false, false), m(W, true, true), m(RENT, false, false)], data: Buffer.from([1]) }),
  new TransactionInstruction({
    programId: CPMM,
    keys: [m(W, true, true), m(AMM_CFG, false, false), m(AUTH, false, false), m(POOL, false, true), m(WSOL, false, false), m(MINT_B, false, false), m(LP_MINT, false, true), m(WSOL_ACCT, false, true), m(CREATOR_B, false, true), m(CREATOR_LP, false, true), m(VAULT_A, false, true), m(VAULT_B, false, true), m(FEE, false, true), m(OBS, false, true), m(TOKEN, false, false), m(TOKEN, false, false), m(TOKEN, false, false), m(ATA, false, false), m(SYSTEM, false, false), m(RENT, false, false)],
    data: data(32, [0xaf, 0xaf, 0x6d, 0x1f, 0x0d, 0x98, 0x9b, 0xed]),
  }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(WSOL_ACCT, false, true), m(W, true, true), m(W, true, true)], data: Buffer.from([9]) }),
];
// The 41-address table: the six accounts the report resolved sit at the reported positions, the rest are placeholders.
const addresses = Array.from({ length: 41 }, () => Keypair.generate().publicKey);
addresses[29] = WSOL; addresses[25] = RENT; addresses[16] = AMM_CFG; addresses[32] = AUTH; addresses[27] = ATA; addresses[34] = FEE;
const table = new AddressLookupTableAccount({ key: TABLE_KEY, state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });

const v0Message = new TransactionMessage({ payerKey: W, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message([table]);
const v0Tx = new VersionedTransaction(v0Message);
const v0Bytes = v0Tx.serialize().length;

// --- the reconstruction matches the real report ---
t.ok("reconstruction: the V0 message is 759 bytes, exactly what the real failure report measured", v0Bytes === 759, String(v0Bytes));
t.ok("reconstruction: 13 static keys + 6 from the lookup table; lookups writable [34], readonly {16,25,27,29,32}", v0Message.staticAccountKeys.length === 13 && v0Message.addressTableLookups.length === 1 && v0Message.addressTableLookups[0].writableIndexes.join() === "34" && [...v0Message.addressTableLookups[0].readonlyIndexes].sort((a, b) => a - b).join() === "16,25,27,29,32");

// --- three ways to get a legacy message ---
// (a) what BALNEX's rebuildWithoutLookupTables does: decompile the V0 message, recompile as legacy
const decompiled = TransactionMessage.decompile(v0Message, { addressLookupTableAccounts: [table] });
const legacyA = decompiled.compileToLegacyMessage();
// (b) what the SDK's own legacy build produces: a plain Transaction of the same instructions
const sdkLegacy = new Transaction({ feePayer: W, recentBlockhash: BLOCKHASH });
sdkLegacy.add(...instructions);
const legacyB = sdkLegacy.compileMessage();
const hex = (msg) => Buffer.from(msg.serialize()).toString("hex");
t.ok("the two legacy builds (decompile of V0, and the SDK-style Transaction) are byte-for-byte the same message", hex(legacyA) === hex(legacyB));

// --- instruction semantics: program, data, accounts, order, flags ---
const keysOf = (msg) => msg.getAccountKeys ? msg.getAccountKeys() : null;
const resolveLegacy = (msg) => msg.compiledInstructions.map((ix) => ({
  program: msg.staticAccountKeys[ix.programIdIndex].toBase58(),
  data: Buffer.from(ix.data).toString("hex"),
  accounts: ix.accountKeyIndexes.map((i) => msg.staticAccountKeys[i].toBase58()),
}));
const expected = instructions.map((ix) => ({ program: ix.programId.toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.keys.map((k) => k.pubkey.toBase58()) }));
const gotLegacy = resolveLegacy(legacyA);
t.ok("legacy: same 4 instructions in the same order", gotLegacy.length === 4 && gotLegacy.every((x, i) => x.program === expected[i].program));
t.ok("legacy: every instruction has identical data bytes", gotLegacy.every((x, i) => x.data === expected[i].data));
t.ok("legacy: every instruction has the identical account list, in the identical order (including the 20 CPMM accounts)", gotLegacy.every((x, i) => x.accounts.join() === expected[i].accounts.join()) && gotLegacy[2].accounts.length === 20);
// V0 resolved the same way
const v0Keys = v0Message.getAccountKeys({ addressLookupTableAccounts: [table] });
const gotV0 = v0Message.compiledInstructions.map((ix) => ({ program: v0Keys.get(ix.programIdIndex).toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.accountKeyIndexes.map((i) => v0Keys.get(i).toBase58()) }));
t.ok("V0 (resolved through the table) and legacy describe identical instructions", JSON.stringify(gotV0) === JSON.stringify(gotLegacy));

// --- signers and writability: unchanged, per account ---
const want = new Map();
for (const ix of instructions) for (const k of [{ pubkey: ix.programId, isSigner: false, isWritable: false }, ...ix.keys]) {
  const id = k.pubkey.toBase58(); const prev = want.get(id) || { signer: false, writable: false };
  want.set(id, { signer: prev.signer || k.isSigner, writable: prev.writable || k.isWritable });
}
want.get(W.toBase58()).signer = true; want.get(W.toBase58()).writable = true; // fee payer
const lk = legacyA.staticAccountKeys;
const flags = lk.map((k, i) => ({ id: k.toBase58(), signer: i < legacyA.header.numRequiredSignatures, writable: legacyA.isAccountWritable(i) }));
t.ok("legacy: the wallet is the fee payer and the ONLY signer (1 required signature)", legacyA.header.numRequiredSignatures === 1 && lk[0].equals(W));
t.ok("legacy: 19 distinct accounts, exactly the accounts of the V0 message (13 static + 6 from the table)", lk.length === 19 && new Set(lk.map((k) => k.toBase58())).size === 19 && lk.every((k) => v0Keys.staticAccountKeys.concat(v0Keys.accountKeysFromLookups.writable, v0Keys.accountKeysFromLookups.readonly).some((x) => x.equals(k))));
t.ok("legacy: every account keeps its signer and writable role exactly as the instructions require", flags.every((f) => { const w = want.get(f.id); return w && w.signer === f.signer && w.writable === f.writable; }), JSON.stringify(flags.filter((f) => { const w = want.get(f.id); return !(w && w.signer === f.signer && w.writable === f.writable); })));
t.ok("legacy: the six table accounts (fee account writable; WSOL, rent, config, authority, ATA program read-only) are static keys now", [FEE, WSOL, RENT, AMM_CFG, AUTH, ATA].every((k) => lk.some((x) => x.equals(k))) && flags.find((f) => f.id === FEE.toBase58()).writable === true && [WSOL, RENT, AMM_CFG, AUTH, ATA].every((k) => flags.find((f) => f.id === k.toBase58()).writable === false));
t.ok("legacy: no lookup tables and a blockhash that is carried over", !legacyA.addressTableLookups?.length && legacyA.recentBlockhash === BLOCKHASH);

// --- size ---
const legacySigned = new VersionedTransaction(legacyA).serialize().length; // includes one (empty) signature slot, like the V0 figure
t.ok("legacy size fits with margin: under the 1232-byte limit (measured below; the earlier 909 was an estimate)", legacySigned < 1232 && legacySigned > v0Bytes, String(legacySigned));
console.log(`MEASURED: V0 ${v0Bytes} bytes, legacy ${legacySigned} bytes (limit 1232), legacy accounts ${lk.length}`);

// --- it still round-trips and is what a wallet receives ---
const roundTrip = VersionedTransaction.deserialize(new VersionedTransaction(legacyA).serialize());
t.ok("legacy serialization round-trips to the same message", hex(roundTrip.message) === hex(legacyA) && roundTrip.version === "legacy");
const signedByWallet = (() => { const kp = Keypair.generate(); const tx = new Transaction({ feePayer: kp.publicKey, recentBlockhash: BLOCKHASH }); tx.add(...instructions.slice(0, 0)); return tx; })();
t.ok("(sanity) an empty legacy Transaction object is constructible with this library", signedByWallet instanceof Transaction);
process.exit(t.done("poolLegacyReal (REAL @solana/web3.js, reconstruction of the real report; no network, not the live SDK)") ? 1 : 0);
