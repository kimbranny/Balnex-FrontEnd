// MOCKED (fake legacy transaction + fake connection; no RPC, wallet or chain). Proves the ordering and safety logic of the
// pre-signing blockhash refresh. The real web3.js byte-level proof is in refreshBlockhashReal.test.mjs (CI). Nothing here
// says anything about Phantom mobile.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", prelude);
const t = makeRunner();
const key = (n) => ({ toBase58: () => n });
// legacy-shaped fake: compileMessage() ignores the blockhash unless `drift` is set (simulates a refresh that changes the operation)
const mkTx = (o = {}) => {
  const tx = {
    feePayer: key("WALLET"), recentBlockhash: "OLD", lastValidBlockHeight: 100, blockhashAcquiredAt: Date.now() - 50000,
    signatures: o.signed ? [{ publicKey: key("WALLET"), signature: Buffer.alloc(64, 1) }] : [{ publicKey: key("WALLET"), signature: null }],
    compileMessage() { return { header: { n: 1 }, accountKeys: [key("WALLET"), key("PROG")], instructions: [{ programIdIndex: 1, accounts: [0], data: o.drift && tx.recentBlockhash !== "OLD" ? "CHANGED" : "AAAA" }] }; },
  };
  return tx;
};
const conn = (o = {}) => ({
  rpcEndpoint: "https://api.devnet.solana.com/x?key=SECRET",
  calls: [],
  getLatestBlockhash: async function () { this.calls.push("latest"); if (o.latestThrows) throw new Error("rpc down"); return { blockhash: "NEW", lastValidBlockHeight: 250 }; },
  getFeeForMessage: async function () { this.calls.push("fee"); if (o.feeThrows) throw new Error("fee down"); return { value: o.fee ?? 5000 }; },
  isBlockhashValid: async () => ({ value: true }),
  getBlockHeight: async () => 120,
  sendRawTransaction: async function () { this.calls.push("send"); return "SIG"; },
  getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed" }] }),
});

// happy path: refreshed BEFORE signing, wallet sees the NEW blockhash, fee recomputed, submitted = what was signed
{ const tx = mkTx(), c = conn(); const order = []; let seenBh, seenLv;
  const signed = { serialize: () => Buffer.from("signed-bytes") };
  c.sendRawTransaction = async (b) => { order.push("send:" + b.toString()); return "SIG"; };
  const r = await R.signSendConfirm({ connection: c, transaction: tx, refreshBlockhash: true, reviewedFeeLamports: 5000,
    signTransaction: async (x) => { order.push("sign"); seenBh = x.recentBlockhash; seenLv = x.lastValidBlockHeight; return signed; }, onStage: () => {} });
  t.ok("blockhash and lastValidBlockHeight are refreshed before the wallet is asked", seenBh === "NEW" && seenLv === 250);
  t.ok("fee is recalculated on the refreshed message (after the refresh, before signing)", c.calls.indexOf("latest") < c.calls.lastIndexOf("fee") && c.calls.includes("fee"));
  t.ok("what is submitted is exactly the wallet's signed bytes (never modified after signing)", order.join(",") === "sign,send:signed-bytes" && r.signature === "SIG");
  t.ok("exactly one wallet request and one submission", order.filter((x) => x === "sign").length === 1 && c.calls.filter((x) => x === "send").length === 0 && order.filter((x) => x.startsWith("send")).length === 1); }

// guarded off by default (desktop / other flows unchanged)
{ const tx = mkTx(), c = conn(); let bh;
  await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: async (x) => { bh = x.recentBlockhash; return { serialize: () => Buffer.from("s") }; } });
  t.ok("without the option nothing is refreshed (existing behaviour)", bh === "OLD" && !c.calls.includes("latest")); }

// already signed: untouched
{ const tx = mkTx({ signed: true }), c = conn(); let bh;
  await R.signSendConfirm({ connection: c, transaction: tx, refreshBlockhash: true, signTransaction: async (x) => { bh = x.recentBlockhash; return { serialize: () => Buffer.from("s") }; } });
  t.ok("a transaction that already carries a signature is never modified", bh === "OLD" && !c.calls.includes("latest")); }

// versioned: untouched
{ const tx = { version: 0, message: { recentBlockhash: "V0BH" }, serialize: () => Buffer.from("v") }, c = conn(); let bh;
  await R.signSendConfirm({ connection: c, transaction: tx, refreshBlockhash: true, signTransaction: async (x) => { bh = x.message.recentBlockhash; return { serialize: () => Buffer.from("s") }; } });
  t.ok("versioned (V0) transactions are not refreshed", bh === "V0BH" && !c.calls.includes("latest")); }

// failures: nothing signed, nothing sent, original blockhash restored
const fails = async (name, cOpts, txOpts, extra, check) => {
  const tx = mkTx(txOpts), c = conn(cOpts); let signCalls = 0, e;
  try { await R.signSendConfirm({ connection: c, transaction: tx, refreshBlockhash: true, ...extra, signTransaction: async () => { signCalls++; return { serialize: () => Buffer.from("s") }; } }); } catch (x) { e = x; }
  t.ok(`${name}: wallet never asked, nothing sent, prepare stage`, e?.stage === "prepare" && e.details.submitted === false && signCalls === 0 && !c.calls.includes("send"));
  check?.(e, tx);
};
await fails("fresh blockhash unavailable", { latestThrows: true }, {}, {}, (e, tx) => t.ok("  original blockhash kept", tx.recentBlockhash === "OLD"));
await fails("fee can't be recalculated", { feeThrows: true }, {}, {}, (e, tx) => t.ok("  fee failure is visible and the blockhash is restored", e.details.feeEstimateFailed === true && tx.recentBlockhash === "OLD" && tx.lastValidBlockHeight === 100));
await fails("fee rose above the reviewed fee", { fee: 9000 }, {}, { reviewedFeeLamports: 5000 }, (e, tx) => t.ok("  asks for a new review, blockhash restored", e.details.feeChanged === true && tx.recentBlockhash === "OLD"));
await fails("refresh would alter the transaction", {}, { drift: true }, {}, (e, tx) => t.ok("  cancelled and restored (fingerprint mismatch)", /would have changed the transaction/.test(e.message) && tx.recentBlockhash === "OLD"));

// timeline in the copied Technical details
{ const tx = mkTx(), c = conn(); c.sendRawTransaction = async () => { throw new Error("Transaction simulation failed: Blockhash not found"); }; c.isBlockhashValid = async () => ({ value: false }); let n = 0; c.isBlockhashValid = async () => ({ value: ++n === 1 });
  let e; try { await R.signSendConfirm({ connection: c, transaction: tx, refreshBlockhash: true, reviewedFeeLamports: 5000, signTransaction: async () => ({ serialize: () => Buffer.from("s") }) }); } catch (x) { e = x; }
  const d = R.describeError(e);
  t.ok("Technical details now include the complete timeline", !!d.timeline && d.timeline.refreshedBeforeSigning === true && d.timeline.previousBlockhash === "OLD" && d.timeline.blockhash === "NEW" && d.timeline.lastValidBlockHeight === 250 && d.timeline.feeLamportsAfterRefresh === 5000 && d.timeline.endpoint === "api.devnet.solana.com" && d.timeline.heightAtSignRequest === 120 && d.timeline.heightAtSubmit === 120 && !!d.timeline.signedAt);
  t.ok("Technical details carry the blockhash classification, and no secret", d.blockhashFailure === "expired" && !JSON.stringify(d).includes("SECRET")); }
{ const src = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  t.ok("only Devnet legacy Create Pool opts in", /refreshBlockhash: active\.legacy && CLUSTER === "devnet"/.test(src) && /reviewedFeeLamports: active\.cost\.networkFee/.test(src));
  const lib = fs.readFileSync("src/lib/txRunner.js", "utf8");
  t.ok("no automatic retry added: still exactly one signTransaction call site", (lib.match(/await signTransaction\(/g) || []).length === 1); }
process.exit(t.done("refreshBlockhash (MOCKED)") ? 1 : 0);
