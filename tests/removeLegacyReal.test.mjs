// Proof that the legacy (no lookup table) Remove Liquidity message is the same transaction as the V0 one.
// Real @solana/web3.js, NO network. REPRESENTATIVE, not the live SDK output: it uses the SDK's real instruction layout for
// the CPMM withdraw (14 accounts, 32 data bytes) inside the SDK's usual wrapped-SOL sequence (create temp account, initialize,
// withdraw, close = 4 instructions, like the 720-byte V0 transaction in the failure report). The pool, LP mint and LP account
// are the real ones from that report; the other accounts are placeholders, so the exact 720 bytes can't be reproduced here.
// It proves instruction/account/privilege equality and size, NOT Phantom compatibility.
// Skipped (printed as SKIPPED) when @solana/web3.js isn't fully installed here; CI (npm ci) runs it.
import { createRequire } from "node:module";
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const t = makeRunner();
let W3;
try {
  W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js");
  if (!W3.TransactionMessage) throw new Error("incomplete");
} catch {
  console.log("SKIPPED removeLegacyReal: @solana/web3.js is not fully installed here (CI runs it)");
  process.exit(0);
}
const { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, Transaction, AddressLookupTableAccount, Keypair } = W3;
const pk = (s) => new PublicKey(s);
const seeded = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 1))).publicKey; // fixed placeholders
const WALLET = seeded(1), TMP_WSOL = seeded(2), USER_TOKEN_ATA = seeded(3), VAULT_A = seeded(4), VAULT_B = seeded(5);
const POOL = pk("38aqRsYsWMHXJf9GmwtCmiG7iD62tR9pbEHEkrS6AuUG");
const LP_MINT = pk("4n9udir3R1TVWXR3SkBdSGEdUyS7TFzMtLKYi4axyuXb");
const LP_ACCOUNT = pk("8zSAC9X2affb2a77DefKBMwxtpCghuq8FHvxGbyWEB3R");
const TOKEN_MINT = seeded(6);
const WSOL = pk("So11111111111111111111111111111111111111112");
const RENT = pk("SysvarRent111111111111111111111111111111111");
const AUTH = pk("CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq");
const TOKEN = pk("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022 = pk("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const MEMO = pk("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const SYSTEM = pk("11111111111111111111111111111111");
const CPMM = pk("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
const TABLE_KEY = pk("EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq");
const BLOCKHASH = "ANqUiYedCvWzeeEd5oQcy7cZKE4BnGk4X3wQmNyysakh";
const PROG = CPMM.toBase58();

const m = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const LP_AMOUNT = 16431676725054n, MIN_A = 891000000000000000n, MIN_B = 297000000n;
const WITHDRAW_DISC = [183, 18, 70, 156, 148, 109, 161, 34];
const withdrawData = Buffer.concat([Buffer.from(WITHDRAW_DISC), u64(LP_AMOUNT), u64(MIN_A), u64(MIN_B)]);
const instructions = [
  new TransactionInstruction({ programId: SYSTEM, keys: [m(WALLET, true, true), m(TMP_WSOL, false, true)], data: Buffer.alloc(124, 7) }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(TMP_WSOL, false, true), m(WSOL, false, false), m(WALLET, true, true), m(RENT, false, false)], data: Buffer.from([1]) }),
  // makeWithdrawCpmmInInstruction, same key order and flags as the SDK source
  new TransactionInstruction({
    programId: CPMM,
    keys: [m(WALLET, true, false), m(AUTH, false, false), m(POOL, false, true), m(LP_ACCOUNT, false, true), m(USER_TOKEN_ATA, false, true), m(TMP_WSOL, false, true), m(VAULT_A, false, true), m(VAULT_B, false, true), m(TOKEN, false, false), m(TOKEN_2022, false, false), m(TOKEN_MINT, false, false), m(WSOL, false, false), m(LP_MINT, false, true), m(MEMO, false, false)],
    data: withdrawData,
  }),
  new TransactionInstruction({ programId: TOKEN, keys: [m(TMP_WSOL, false, true), m(WALLET, true, true), m(WALLET, true, true)], data: Buffer.from([9]) }),
];
// Devnet table: the read-only accounts it holds that this transaction uses (authority, wSOL mint, rent, Token-2022, memo).
const addresses = Array.from({ length: 41 }, (_, i) => seeded(100 + i));
addresses[32] = AUTH; addresses[29] = WSOL; addresses[25] = RENT; addresses[7] = TOKEN_2022; addresses[9] = MEMO;
const table = new AddressLookupTableAccount({ key: TABLE_KEY, state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });

const v0Message = new TransactionMessage({ payerKey: WALLET, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message([table]);
const v0Bytes = new VersionedTransaction(v0Message).serialize().length;
t.ok("representative V0 message uses the lookup table (this is the shape Phantom failed on)", v0Message.addressTableLookups.length === 1 && v0Message.addressTableLookups[0].readonlyIndexes.length >= 3 && v0Message.addressTableLookups[0].writableIndexes.length === 0);

const sdkLegacy = new Transaction({ feePayer: WALLET, recentBlockhash: BLOCKHASH });
sdkLegacy.add(...instructions);
const legacySdk = sdkLegacy.compileMessage();
const legacyRebuilt = TransactionMessage.decompile(v0Message, { addressLookupTableAccounts: [table] }).compileToLegacyMessage();
const hex = (msg) => Buffer.from(msg.serialize()).toString("hex");

const v0Keys = v0Message.getAccountKeys({ addressLookupTableAccounts: [table] });
const v0All = v0Keys.staticAccountKeys.concat(v0Keys.accountKeysFromLookups.writable, v0Keys.accountKeysFromLookups.readonly);
const resolveV0 = v0Message.compiledInstructions.map((ix) => ({ program: v0Keys.get(ix.programIdIndex).toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.accountKeyIndexes.map((i) => v0Keys.get(i).toBase58()) }));
const expected = instructions.map((ix) => ({ program: ix.programId.toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.keys.map((k) => k.pubkey.toBase58()) }));
t.ok("V0 resolved through the table equals the intended instructions (reconstruction sanity)", JSON.stringify(resolveV0) === JSON.stringify(expected));

const want = new Map();
for (const ix of instructions) for (const k of [{ pubkey: ix.programId, isSigner: false, isWritable: false }, ...ix.keys]) {
  const id = k.pubkey.toBase58(); const prev = want.get(id) || { signer: false, writable: false };
  want.set(id, { signer: prev.signer || k.isSigner, writable: prev.writable || k.isWritable });
}
want.get(WALLET.toBase58()).signer = true; want.get(WALLET.toBase58()).writable = true; // fee payer

// BALNEX's own plan check, loaded from the real source, run on the REAL web3.js legacy and V0 messages
const tokenSrc = fs.readFileSync("src/lib/tokenCreation.js", "utf8").replace(/^import .*$/gm, "");
const M = await loadSrc("lib/removeLiquidity.js", tokenSrc.replace("${CLUSTER}", "devnet"));
const plan = { burnRaw: LP_AMOUNT, minARaw: MIN_A, minBRaw: MIN_B };

function checkLegacy(name, msg, tx) {
  const lk = msg.staticAccountKeys;
  const got = msg.compiledInstructions.map((ix) => ({ program: lk[ix.programIdIndex].toBase58(), data: Buffer.from(ix.data).toString("hex"), accounts: ix.accountKeyIndexes.map((i) => lk[i].toBase58()) }));
  t.ok(`${name}: same 4 instructions in the same order, same programs`, got.length === 4 && got.every((x, i) => x.program === expected[i].program));
  t.ok(`${name}: identical data bytes in every instruction (the withdraw LP amount and both minimums included)`, got.every((x, i) => x.data === expected[i].data));
  t.ok(`${name}: identical account list in identical order in every instruction (14 CPMM withdraw accounts)`, got.every((x, i) => x.accounts.join() === expected[i].accounts.join()) && got[2].accounts.length === 14);
  t.ok(`${name}: resolves to exactly the same instructions as the V0 message`, JSON.stringify(got) === JSON.stringify(resolveV0));
  t.ok(`${name}: wallet is the fee payer and the ONLY signer (1 required signature)`, msg.header.numRequiredSignatures === 1 && lk[0].equals(WALLET));
  t.ok(`${name}: exactly the V0 message's accounts (static + table), each once`, new Set(lk.map((k) => k.toBase58())).size === lk.length && lk.length === v0All.length && lk.every((k) => v0All.some((x) => x.equals(k))) && v0All.every((k) => lk.some((x) => x.equals(k))));
  const flags = lk.map((k, i) => ({ id: k.toBase58(), signer: i < msg.header.numRequiredSignatures, writable: msg.isAccountWritable(i) }));
  const bad = flags.filter((f) => { const w = want.get(f.id); return !(w && w.signer === f.signer && w.writable === f.writable); });
  t.ok(`${name}: every account keeps the signer and writable role the instructions require`, bad.length === 0, JSON.stringify(bad));
  t.ok(`${name}: the former table accounts are plain read-only keys (authority, wSOL mint, rent, Token-2022, memo)`, [AUTH, WSOL, RENT, TOKEN_2022, MEMO].every((k) => flags.find((f) => f.id === k.toBase58())?.writable === false));
  t.ok(`${name}: no lookup tables, blockhash carried over`, !msg.addressTableLookups?.length && msg.recentBlockhash === BLOCKHASH);
  const size = new VersionedTransaction(msg).serialize().length;
  t.ok(`${name}: size fits under the 1232-byte limit (measured)`, size < 1232, String(size));
  const rt = VersionedTransaction.deserialize(new VersionedTransaction(msg).serialize());
  t.ok(`${name}: serialization round-trips to the same message`, hex(rt.message) === hex(msg) && rt.version === "legacy");
  t.ok(`${name}: BALNEX's real plan check decodes it: LP amount and both minimums match, nothing flagged`, M.checkWithdrawAgainstTransaction(tx, PROG, plan).length === 0);
  t.ok(`${name}: ...and a different LP amount or weaker minimum is still caught`, M.checkWithdrawAgainstTransaction(tx, PROG, { ...plan, burnRaw: LP_AMOUNT + 1n }).some((p) => /burns/.test(p)) && M.checkWithdrawAgainstTransaction(tx, PROG, { ...plan, minARaw: MIN_A + 1n }).length === 1);
  return size;
}
const sizeSdk = checkLegacy("SDK-style legacy (what Remove Liquidity builds on Devnet)", legacySdk, sdkLegacy);
const sizeRebuilt = checkLegacy("rebuilt-from-V0 legacy (rebuildWithoutLookupTables)", legacyRebuilt, { message: legacyRebuilt });
t.ok("BALNEX's plan check also decodes the V0 message (unchanged Mainnet path)", M.checkWithdrawAgainstTransaction(new VersionedTransaction(v0Message), PROG, plan).length === 0);
t.ok("the two legacy builds may order keys differently but are the same transaction (same size and account count)", sizeSdk === sizeRebuilt && legacySdk.staticAccountKeys.length === legacyRebuilt.staticAccountKeys.length);
const unsigned = sdkLegacy.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
t.ok("the legacy Transaction object the wallet receives serializes within the limit", unsigned < 1232 && unsigned === sizeSdk, `${unsigned} vs ${sizeSdk}`);
console.log(`MEASURED (representative): V0 ${v0Bytes} bytes, legacy ${sizeSdk} bytes (limit 1232), legacy accounts ${legacySdk.staticAccountKeys.length}`);
process.exit(t.done("removeLegacyReal (REAL @solana/web3.js, representative Remove Liquidity; no network, not the live SDK)") ? 1 : 0);
