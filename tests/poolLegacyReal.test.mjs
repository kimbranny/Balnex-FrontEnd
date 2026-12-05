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

// --- two ways to get a legacy message ---
// (a) the SDK's own legacy build, which is what Create Pool now uses on Devnet: a plain Transaction of the same instructions
const sdkLegacy = new Transaction({ feePayer: W, recentBlockhash: BLOCKHASH });
sdkLegacy.add(...instructions);
const legacySdk = sdkLegacy.compileMessage();
// (b) what BALNEX's rebuildWithoutLookupTables does: decompile the V0 message and recompile it as legacy
const legacyRebuilt = TransactionMessage.decompile(v0Message, { addressLookupTableAccounts: [table] }).compileToLegacyMessage();
const hex = (msg) => Buffer.from(msg.serialize()).toString("hex");

const v0Keys = v0Message.getAccountKeys({ addressLookupTableAccounts: [table] });
const v0All = v0Keys.staticAccountKeys.concat(v0Keys.accountKeysFromLookups.writable, v0Keys.accountKeysFromLookups.readonly);
const gotV0 = v0Message.compiledInstructions.map((ix) => ({ program: v0Keys.get(ix.programIdIndex).toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.accountKeyIndexes.map((i) => v0Keys.get(i).toBase58()) }));
const expected = instructions.map((ix) => ({ program: ix.programId.toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.keys.map((k) => k.pubkey.toBase58()) }));
t.ok("V0 resolved through the table equals the intended instructions (reconstruction sanity)", JSON.stringify(gotV0) === JSON.stringify(expected));

const want = new Map(); // the role each account must have, derived straight from the instruction metas
for (const ix of instructions) for (const k of [{ pubkey: ix.programId, isSigner: false, isWritable: false }, ...ix.keys]) {
  const id = k.pubkey.toBase58(); const prev = want.get(id) || { signer: false, writable: false };
  want.set(id, { signer: prev.signer || k.isSigner, writable: prev.writable || k.isWritable });
}

function checkLegacy(name, msg) {
  const lk = msg.staticAccountKeys;
  const got = msg.compiledInstructions.map((ix) => ({ program: lk[ix.programIdIndex].toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.accountKeyIndexes.map((i) => lk[i].toBase58()) }));
  t.ok(`${name}: same 4 instructions in the same order, same programs`, got.length === 4 && got.every((x, i) => x.program === expected[i].program));
  t.ok(`${name}: identical data bytes in every instruction`, got.every((x, i) => x.data === expected[i].data));
  t.ok(`${name}: identical account list in identical order in every instruction (20 CPMM accounts)`, got.every((x, i) => x.accounts.join() === expected[i].accounts.join()) && got[2].accounts.length === 20);
  t.ok(`${name}: resolves to exactly the same instructions as the V0 message`, JSON.stringify(got) === JSON.stringify(gotV0));
  t.ok(`${name}: wallet is the fee payer and the ONLY signer (1 required signature)`, msg.header.numRequiredSignatures === 1 && lk[0].equals(W));
  t.ok(`${name}: 19 distinct accounts = exactly the V0 message's 13 static + 6 table accounts`, lk.length === 19 && new Set(lk.map((k) => k.toBase58())).size === 19 && lk.every((k) => v0All.some((x) => x.equals(k))) && v0All.every((k) => lk.some((x) => x.equals(k))));
  const flags = lk.map((k, i) => ({ id: k.toBase58(), signer: i < msg.header.numRequiredSignatures, writable: msg.isAccountWritable(i) }));
  const bad = flags.filter((f) => { const w = want.get(f.id); return !(w && w.signer === f.signer && w.writable === f.writable); });
  t.ok(`${name}: every account keeps the signer and writable role the instructions require`, bad.length === 0, JSON.stringify(bad));
  t.ok(`${name}: the six former table accounts are plain keys with the right roles (fee account writable, the other five read-only)`, flags.find((f) => f.id === FEE.toBase58()).writable === true && [WSOL, RENT, AMM_CFG, AUTH, ATA].every((k) => flags.find((f) => f.id === k.toBase58()).writable === false));
  t.ok(`${name}: no lookup tables, blockhash carried over`, !msg.addressTableLookups?.length && msg.recentBlockhash === BLOCKHASH);
  const size = new VersionedTransaction(msg).serialize().length; // one empty signature slot, like the V0 figure
  t.ok(`${name}: size fits under the 1232-byte limit (measured)`, size < 1232, String(size));
  const rt = VersionedTransaction.deserialize(new VersionedTransaction(msg).serialize());
  t.ok(`${name}: serialization round-trips to the same message`, hex(rt.message) === hex(msg) && rt.version === "legacy");
  return size;
}
const sizeSdk = checkLegacy("SDK-style legacy (what Create Pool builds on Devnet)", legacySdk);
const sizeRebuilt = checkLegacy("rebuilt-from-V0 legacy (BALNEX's rebuildWithoutLookupTables)", legacyRebuilt);
t.ok("the two legacy messages may order the keys differently but are the same transaction (same size, same account set)", sizeSdk === sizeRebuilt && legacySdk.staticAccountKeys.length === legacyRebuilt.staticAccountKeys.length);
// the legacy Transaction object itself (what the wallet receives) serializes unsigned at the same size plus nothing hidden
const unsigned = sdkLegacy.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
t.ok("the legacy Transaction object the wallet receives serializes within the limit", unsigned < 1232 && unsigned === sizeSdk, `${unsigned} vs ${sizeSdk}`);
console.log(`MEASURED: V0 ${v0Bytes} bytes, legacy ${sizeSdk} bytes (limit 1232), legacy accounts ${legacySdk.staticAccountKeys.length}, identical byte order SDK vs rebuilt: ${hex(legacySdk) === hex(legacyRebuilt)}`);
process.exit(t.done("poolLegacyReal (REAL @solana/web3.js, reconstruction of the real report; no network, not the live SDK)") ? 1 : 0);
