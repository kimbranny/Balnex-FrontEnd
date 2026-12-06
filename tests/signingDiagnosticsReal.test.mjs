// REAL @solana/web3.js, NO network, NO real wallet. Regression tests for the Create Pool signing flow on a legacy
// transaction whose blockhash was refreshed right before signing, using STRICT serialization (the default that rejects a
// missing signature). The "wallets" are local simulations of the documented routes (in-place addSignature, wire-bytes
// round trip as used by Mobile Wallet Adapter, unsigned fallback, message-changing). They prove BALNEX's own handling and
// diagnostics only; they say NOTHING about the real Phantom app. Skipped locally; CI runs it.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
let W3;
try { W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js"); if (!W3.TransactionMessage) throw new Error("incomplete"); }
catch { console.log("SKIPPED signingDiagnosticsReal: @solana/web3.js is not fully installed here (CI runs it)"); process.exit(0); }
globalThis.__W3 = W3;
const R = await loadSrc("lib/txRunner.js", "const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;");
const { Keypair, Transaction, SystemProgram } = W3;
const kp = Keypair.generate(), other = Keypair.generate().publicKey;
const bh = () => Keypair.generate().publicKey.toBase58();
const NONSTRICT = { requireAllSignatures: false, verifySignatures: false };

const build = () => new Transaction({ feePayer: kp.publicKey, recentBlockhash: bh() }).add(
  SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: other, lamports: 1000 }),
  SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: other, lamports: 2000 }));
const signedCopy = (tx) => { const c = Transaction.from(tx.serialize(NONSTRICT)); c.partialSign(kp); return c; };

const FRESH = bh();
const mkConn = (capture) => ({
  rpcEndpoint: "https://api.devnet.solana.com",
  getLatestBlockhash: async () => ({ blockhash: FRESH, lastValidBlockHeight: 900 }),
  getFeeForMessage: async () => ({ value: 5000 }),
  isBlockhashValid: async () => ({ value: true }),
  getBlockHeight: async () => 800,
  sendRawTransaction: async (bytes) => { capture.bytes = Buffer.from(bytes); throw new Error("captured, not sent"); },
  getSignatureStatuses: async () => ({ value: [null] }),
});
// the exact pre-sign sequence BALNEX performs: an unsigned inspection serialization first (this populates the slot array)
const prepare = () => { const tx = build(); tx.serialize(NONSTRICT); return tx; };
const go = async (wallet, { refresh = true } = {}) => {
  const tx = prepare(), cap = {}; let e;
  try { await R.signSendConfirm({ connection: mkConn(cap), transaction: tx, refreshBlockhash: refresh, reviewedFeeLamports: 5000, signTransaction: (x) => wallet(x) }); } catch (x) { e = x; }
  return { tx, cap, e, tl: e?.details?.timeline };
};

// ---- route 1: in-place addSignature (injected-provider style) ----
{ const { tx, cap, tl } = await go(async (x) => { const sig = signedCopy(x).signatures[0].signature; x.addSignature(kp.publicKey, sig); return x; });
  t.ok("refreshed blockhash is the one the wallet signed", tx.recentBlockhash === FRESH && tl.refreshedBeforeSigning === true && tl.blockhashAfterSigning === FRESH);
  t.ok("slots: EMPTY before the wallet, POPULATED after", tl.signatureSlotsBefore[0].state === "empty" && tl.signatureSlotsAfter[0].state === "populated" && tl.signatureSlotsBefore[0].publicKey === kp.publicKey.toBase58());
  t.ok("the returned signature verifies cryptographically (present and complete)", tl.signatureVerification.present === true && tl.signatureVerification.complete === true);
  t.ok("the message is byte-identical before and after signing; fee payer unchanged", tl.messageUnchangedBySigning === true && tl.feePayerAfterSigning === kp.publicKey.toBase58());
  t.ok("STRICT serialization succeeds and is exactly what is submitted", cap.bytes && Buffer.compare(cap.bytes, tx.serialize()) === 0);
  const back = Transaction.from(cap.bytes);
  t.ok("the submitted bytes decode to a fully, validly signed legacy transaction", back.verifySignatures(true) === true && back.recentBlockhash === FRESH && back.feePayer.equals(kp.publicKey)); }

// ---- route 2: wire-bytes round trip (Mobile Wallet Adapter style): new object returned ----
{ const { tx, cap, tl } = await go(async (x) => Transaction.from(signedCopy(Transaction.from(x.serialize(NONSTRICT))).serialize()));
  t.ok("round-trip wallet: a NEW object is returned and recognised as such", tl.returnedSameObject === false && tl.returnedKind === "legacy");
  t.ok("round-trip wallet: slots populated, verification complete, message unchanged", tl.signatureSlotsAfter[0].state === "populated" && tl.signatureVerification.complete === true && tl.messageUnchangedBySigning === true);
  t.ok("round-trip wallet: strict serialization of the RETURNED transaction is what is submitted", cap.bytes && Transaction.from(cap.bytes).verifySignatures(true) && Transaction.from(cap.bytes).recentBlockhash === FRESH); }

// ---- the same flows WITHOUT the refresh, to show the refresh itself doesn't change the outcome ----
{ const a = await go(async (x) => { x.addSignature(kp.publicKey, signedCopy(x).signatures[0].signature); return x; }, { refresh: false });
  t.ok("without refresh the same wallet flow also passes strict serialization (the refresh adds no failure of its own)", a.tl.signatureVerification.complete === true && Transaction.from(a.cap.bytes).verifySignatures(true) && a.tl.refreshedBeforeSigning === undefined); }

// ---- wallet returns the transaction UNSIGNED (e.g. an adapter fallback): must never be submitted ----
{ const { cap, e, tl } = await go(async (x) => x);
  t.ok("unsigned return: recorded (slot empty, verification incomplete)", tl.signatureSlotsAfter[0].state === "empty" && tl.signatureVerification.complete === false && tl.walletReturned === true);
  t.ok("unsigned return: strict serialize refuses; NOTHING is submitted", !cap.bytes && e.stage === "submission" && e.details.submitted === false);
  t.ok("unsigned return: web3.js's own message names the fee payer exactly like the reported failure", e.message.includes("Signature verification failed.") && e.message.includes(`Missing signature for public key [\`${kp.publicKey.toBase58()}\`]`)); }

// ---- wallet changes the message (e.g. its own blockhash) ----
{ const { tl } = await go(async (x) => { const c = new Transaction({ feePayer: x.feePayer, recentBlockhash: bh() }).add(...x.instructions); c.partialSign(kp); return c; });
  t.ok("a wallet that signs a DIFFERENT message is flagged even though its signature is valid", tl.signatureVerification.complete === true && tl.messageUnchangedBySigning === false); }

// ---- wallet's own strict serialization on the unsigned transaction (what the reported error text would come from) ----
{ const { cap, e, tl } = await go(async (x) => { x.serialize(); return x; }); // default = strict
  t.ok("a wallet running strict serialize on the unsigned tx throws exactly the reported text", e.stage === "signing" && /Missing signature for public key/.test(e.message) && e.message.includes(kp.publicKey.toBase58()));
  t.ok("…and the diagnostics say it threw INSIDE the wallet call, before returning anything", tl.walletReturned === false && tl.walletThrewBeforeReturning === true && /inside the wallet's signTransaction call/.test(tl.failedWhere));
  t.ok("…with slots still empty, message untouched, full stack chain recorded, nothing submitted", tl.signatureSlotsAfterError[0].state === "empty" && tl.messageUnchangedAfterError === true && tl.walletErrorChain[0].stack.length > 20 && !cap.bytes && e.details.submitted === false); }

// ---- the recorded diagnostics are JSON-safe and secret-free ----
{ const { e } = await go(async (x) => { x.serialize(); return x; });
  const json = JSON.stringify(R.describeError(e));
  t.ok("describeError output is JSON-serializable", json.length > 100);
  t.ok("no private key material anywhere in the report", !json.includes(Buffer.from(kp.secretKey).toString("base64")) && !/secretKey/i.test(json)); }
process.exit(t.done("signingDiagnosticsReal (real web3.js, no network)") ? 1 : 0);
