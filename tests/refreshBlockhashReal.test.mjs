// REAL @solana/web3.js, NO network: refreshing the blockhash of an unsigned legacy transaction must change ONLY the
// blockhash bytes of the compiled message. Skipped locally where web3.js isn't fully installed; CI runs it.
// Proves nothing about Phantom.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
let W3;
try { W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js"); if (!W3.TransactionMessage) throw new Error("incomplete"); }
catch { console.log("SKIPPED refreshBlockhashReal: @solana/web3.js is not fully installed here (CI runs it)"); process.exit(0); }
globalThis.__W3 = W3;
const R = await loadSrc("lib/txRunner.js", "const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;");
const { Keypair, Transaction, SystemProgram, PublicKey } = W3;
const payer = Keypair.generate(), a = Keypair.generate().publicKey, b = Keypair.generate().publicKey;
const bh = () => Keypair.generate().publicKey.toBase58(); // 32 random bytes, valid blockhash encoding
const build = () => new Transaction({ feePayer: payer.publicKey, recentBlockhash: bh() }).add(
  SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: a, lamports: 1_000_000 }),
  SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: b, lamports: 2_000_000 }));
const mkConn = (fresh, fee = 5000) => ({ rpcEndpoint: "https://api.devnet.solana.com", getLatestBlockhash: async () => ({ blockhash: fresh, lastValidBlockHeight: 777 }), getFeeForMessage: async () => ({ value: fee }) });

{ const tx = build(); const oldBh = tx.recentBlockhash, fresh = bh();
  const before = new Uint8Array(tx.compileMessage().serialize());
  const tl = {};
  const r = await R.refreshLegacyBlockhash(mkConn(fresh), tx, { reviewedFeeLamports: 5000, timeline: tl });
  const after = new Uint8Array(tx.compileMessage().serialize());
  t.ok("refreshed: new blockhash and lastValidBlockHeight set", r.refreshed && tx.recentBlockhash === fresh && tx.lastValidBlockHeight === 777);
  t.ok("message length unchanged", before.length === after.length);
  const oldBytes = new PublicKey(oldBh).toBytes(), newBytes = new PublicKey(fresh).toBytes();
  const at = Buffer.from(before).indexOf(Buffer.from(oldBytes));
  t.ok("the old blockhash sits at one position in the compiled message", at > 0);
  const diff = []; for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) diff.push(i);
  t.ok("EVERY changed byte lies inside the 32-byte blockhash field", diff.length > 0 && diff.every((i) => i >= at && i < at + 32), JSON.stringify(diff));
  t.ok("the blockhash field now holds exactly the fresh blockhash", Buffer.from(after).subarray(at, at + 32).equals(Buffer.from(newBytes)));
  const z = (u) => { const c = Buffer.from(u); c.fill(0, at, at + 32); return c; };
  t.ok("with the blockhash field blanked, the before and after messages are byte-identical", z(before).equals(z(after)));
  t.ok("timeline records old and new blockhash and the refreshed fee", tl.previousBlockhash === oldBh && tl.blockhash === fresh && tl.feeLamportsAfterRefresh === 5000);
  t.ok("fee payer and unsigned state unchanged", tx.feePayer.equals(payer.publicKey) && tx.signatures.every((s) => !s.signature)); }

{ const tx = build(); tx.partialSign(payer); const bhBefore = tx.recentBlockhash;
  const r = await R.refreshLegacyBlockhash(mkConn(bh()), tx, {});
  t.ok("a transaction that already carries a real signature is left untouched", r.refreshed === false && r.reason === "already-signed" && tx.recentBlockhash === bhBefore); }
{ const tx = build(), bhBefore = tx.recentBlockhash; let e;
  try { await R.refreshLegacyBlockhash(mkConn(bh(), 9999), tx, { reviewedFeeLamports: 5000 }); } catch (x) { e = x; }
  t.ok("a higher fee aborts and restores the original blockhash", e?.details?.feeChanged === true && tx.recentBlockhash === bhBefore); }
process.exit(t.done("refreshBlockhashReal (real web3.js, no network)") ? 1 : 0);
