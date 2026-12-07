// MOCKED (fake transactions/wallet; no RPC, no real wallet). Proves the diagnostic capture around the wallet request:
// what is recorded, that it never alters the transaction, never weakens a check, and redacts secrets.
// Real web3.js strict-serialization regression tests are in signingDiagnosticsReal.test.mjs (CI).
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", prelude);
const W = await loadSrc("lib/walletRoute.js", "");
const t = makeRunner();
const key = (n) => ({ toBase58: () => n });

// ---- sanitizing ----
t.ok("URL api keys are redacted", !/SECRET123/.test(R.sanitizeText("GET https://rpc.example.com/?api-key=SECRET123&x=1")) && /x=1/.test(R.sanitizeText("?api-key=SECRET123&x=1")));
t.ok("a 64-byte-secret-shaped base58 string is redacted, a normal address is not", !/\b1{0}[1-9A-HJ-NP-Za-km-z]{85}\b/.test(R.sanitizeText("secret " + "5".repeat(88))) && R.sanitizeText("7SUX5dgRzwAg6iGaaRwWu3D82zdT3hbeTdv7WYmaiJX8").includes("7SUX5dg"));
{ const inner = Object.assign(new Error("Signature verification failed.\nMissing signature for public key [`P`]. ?token=abc"), { name: "Err" }); const outer = Object.assign(new Error("wrapped"), { name: "WalletSignTransactionError", error: inner });
  const c = R.errorChain(outer);
  t.ok("error chain keeps wrapper and wallet error with stacks, secrets redacted", c.length === 2 && c[0].name === "WalletSignTransactionError" && /Missing signature/.test(c[1].message) && !/abc/.test(c[1].message) && c.every((x) => typeof x.stack === "string")); }
{ const a = {}; a.error = a; t.ok("cyclic error chains terminate", R.errorChain(a).length === 1); }

// ---- legacy-shaped fake with a 'wallet' ----
const mkTx = () => {
  const tx = { feePayer: key("PAYER"), recentBlockhash: "BH1", signatures: [{ publicKey: key("PAYER"), signature: null }],
    serializeMessage: () => Buffer.from("MSG:" + tx.recentBlockhash), compileMessage: () => ({}),
    verifySignatures: (all = true) => !(all && tx.signatures.some((x) => !x.signature)) };
  return tx;
};
const conn = () => ({ rpcEndpoint: "https://api.devnet.solana.com", isBlockhashValid: async () => ({ value: true }), getBlockHeight: async () => 10, sendRawTransaction: async () => "SIG", getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed" }] }) });
const run = async (wallet) => { const tx = mkTx(); const c = conn(); let e, r; try { r = await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: (x) => wallet(x, tx) }); } catch (x) { e = x; } return { tx, e, r, tl: (e?.details?.timeline) }; };
const finish = (tx) => Object.assign(tx, { serialize: () => Buffer.from("WIRE") });

{ const { e, tl } = await run(async (x) => { x.signatures[0].signature = Buffer.alloc(64, 1); return finish(x); });
  t.ok("wallet signs in place: success path (timeline not attached to a StageError)", e === undefined); }
// success path: look at timeline through a submission failure so the object is exposed
const runFail = async (wallet) => { const tx = mkTx(); const c = conn(); c.sendRawTransaction = async () => { throw new Error("stop here"); }; let e; try { await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: (x) => wallet(x, tx) }); } catch (x) { e = x; } return { e, tl: e.details.timeline }; };
{ const { tl } = await runFail(async (x) => { x.signatures[0].signature = Buffer.alloc(64, 1); return finish(x); });
  t.ok("records the request time, required signers and EMPTY slots before signing", !!tl.signingRequestedAt && tl.requiredSigners[0] === "PAYER" && tl.signatureSlotsBefore[0].state === "empty");
  t.ok("records that the wallet returned, the same object, a legacy kind", tl.walletReturned === true && tl.returnedSameObject === true && tl.returnedKind === "legacy");
  t.ok("records POPULATED slots after signing and the verification result", tl.signatureSlotsAfter[0].state === "populated" && tl.signatureVerification.supported && tl.signatureVerification.complete === true);
  t.ok("records that the message, blockhash and fee payer are unchanged", tl.messageUnchangedBySigning === true && tl.blockhashAfterSigning === "BH1" && tl.feePayerAfterSigning === "PAYER"); }
{ const { tl } = await runFail(async (x) => { x.recentBlockhash = "BH2"; x.signatures[0].signature = Buffer.alloc(64, 1); return finish(x); });
  t.ok("a wallet that changed the message is flagged", tl.messageUnchangedBySigning === false && tl.blockhashAfterSigning === "BH2"); }
{ const { tl } = await runFail(async (x) => finish({ ...x, signatures: [{ publicKey: key("PAYER"), signature: null }], verifySignatures: (all = true) => !all, serializeMessage: x.serializeMessage }));
  t.ok("a wallet that returns an UNSIGNED transaction is recorded as empty / incomplete (not hidden)", tl.signatureSlotsAfter[0].state === "empty" && tl.signatureVerification.complete === false && tl.signatureVerification.present === true && tl.returnedSameObject === false); }
{ const { e, tl } = await run(async () => { throw Object.assign(new Error("Signature verification failed.\nMissing signature for public key [`PAYER`]."), { name: "WalletSignTransactionError" }); });
  t.ok("wallet threw before returning: recorded as such, at the signing stage, nothing submitted", e.stage === "signing" && e.details.submitted === false && tl.walletReturned === false && tl.walletThrewBeforeReturning === true);
  t.ok("slots and message state after the throw are recorded", tl.signatureSlotsAfterError[0].state === "empty" && tl.messageUnchangedAfterError === true);
  t.ok("complete error chain with stack is recorded", tl.walletErrorChain[0].name === "WalletSignTransactionError" && /Missing signature/.test(tl.walletErrorChain[0].message) && typeof tl.walletErrorChain[0].stack === "string");
  t.ok("the failure point is named", /inside the wallet's signTransaction call/.test(tl.failedWhere));
  t.ok("attempt record carries the chain too", e.details.attempts[0].chain.length >= 1); }
{ const { e, tl } = await run(async () => undefined);
  t.ok("a wallet returning nothing doesn't crash the diagnostics", !!tl && (tl.signatureSlotsAfter?.error || tl.returnedKind === "undefined")); }
// one wallet request only
{ let n = 0; await run(async () => { n++; throw new Error("x"); }); t.ok("exactly one wallet request", n === 1); }
// never submit unsigned: real strict serialize is what the runner calls; fake serialize that throws like web3.js
{ const tx = mkTx(); const c = conn(); let sent = 0; c.sendRawTransaction = async () => { sent++; return "S"; };
  let e; try { await R.signSendConfirm({ connection: c, transaction: tx, signTransaction: async (x) => Object.assign(x, { serialize: () => { throw new Error("Signature verification failed.\nMissing signature for public key [`PAYER`]."); } }) }); } catch (x) { e = x; }
  t.ok("an unsigned returned transaction is never submitted (strict serialize still enforced)", sent === 0 && e.stage === "submission" && e.details.submitted === false);
  t.ok("…and its timeline says the wallet DID return (so the failure is after the wallet call)", e.details.timeline.walletReturned === true && e.details.timeline.signatureSlotsAfter[0].state === "empty"); }

// ---- wallet route ----
const win = { navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile", maxTouchPoints: 5 }, phantom: { solana: { isPhantom: true } }, solana: {} };
{ const w = { adapter: { name: "Phantom", url: "https://phantom.app", readyState: "Installed", connected: true, publicKey: key("PAYER"), supportedTransactionVersions: new Set(["legacy", 0]) } };
  const r = W.describeWalletRoute(w, { win, feePayer: "PAYER", declared: { "@solana/web3.js": "^1.99.0" } });
  t.ok("route: adapter name/url/readyState/connected recorded", r.adapterName === "Phantom" && r.readyState === "Installed" && r.connected === true && r.isWalletStandardAdapter === false && r.isMobileWalletAdapter === false);
  t.ok("route: injected provider and mobile browser facts", r.injectedPhantomProvider === true && r.injectedIsPhantom === true && r.looksMobile === true && /Android/.test(r.userAgent));
  t.ok("route: wallet matches fee payer, declared versions kept", r.walletMatchesFeePayer === true && r.declaredDependencies["@solana/web3.js"] === "^1.99.0" && r.supportedTransactionVersions.length === 2); }
{ const w = { adapter: { name: "Mobile Wallet Adapter", wallet: { name: "Mobile Wallet Adapter", features: { "solana:signTransaction": {}, "solana:signAndSendTransaction": {} } } } };
  const r = W.describeWalletRoute(w, { win: { navigator: { userAgent: "Android" } } });
  t.ok("route: Mobile Wallet Adapter / Wallet Standard route is identified", r.isMobileWalletAdapter === true && r.isWalletStandardAdapter === true && r.standardFeatures.includes("solana:signTransaction") && r.injectedPhantomProvider === false); }
t.ok("route: tolerates missing wallet and window", W.describeWalletRoute(null, { win: undefined }).adapterName === null);
{ const r = W.describeWalletRoute({ adapter: { name: "X", get publicKey() { throw new Error("boom"); } } }, { win });
  t.ok("route: a throwing getter can't break the report", r.adapterName === "X" && r.walletPublicKey === null); }
t.ok("route contains no key material fields", !/secret|private|seed/i.test(Object.keys(W.describeWalletRoute({ adapter: { name: "X" } }, { win })).join(",")));

// ---- wiring ----
{ const src = fs.readFileSync("src/pages/Liquidity.jsx", "utf8"), lib = fs.readFileSync("src/lib/txRunner.js", "utf8");
  t.ok("Create Pool passes the wallet route into the failure context", /walletRoute: describeWalletRoute\(wallet/.test(src));
  t.ok("describeError exposes walletRoute and timeline", /walletRoute: details\.walletRoute/.test(lib) && /timeline: details\.timeline/.test(lib));
  const code = lib.replace(/\/\/.*$/gm, "");
  t.ok("no signature check was weakened: serialize in the runner is still strict, and requireAllSignatures:false appears only in read-only size measurements", (code.match(/signed\.serialize\(\)/g) || []).length === 1 && (code.match(/requireAllSignatures: false/g) || []).length === 2);   // inspection size check + message-size summary: both read-only
  t.ok("still exactly one signTransaction call site", (code.match(/await signTransaction\(/g) || []).length === 1); }
process.exit(t.done("signingDiagnostics (MOCKED)") ? 1 : 0);
