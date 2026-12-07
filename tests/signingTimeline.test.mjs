// MOCKED (fake transaction objects and connection; no RPC, no wallet). Logic of the signing-timeline diagnostics:
// real wait measurement, timestamped heights and block rate, message summary and exact change report.
// Real web3.js equivalents are in signingTimelineReal.test.mjs (CI).
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const prelude = `const SystemProgram={programId:{toBase58:()=>"11111111111111111111111111111111"}};const PublicKey=class{};const TransactionMessage={};const VersionedTransaction=class{};`;
const R = await loadSrc("lib/txRunner.js", prelude);
const t = makeRunner();
const key = (n) => ({ toBase58: () => n });
const ix = (program, accounts, data) => ({ programIdIndex: program, accountKeyIndexes: accounts, data: Uint8Array.from(data) });
const KEYS = ["PAYER", "A", "B", "PROG1", "PROG2"];
const fakeTx = (o = {}) => {
  const keys = (o.keys || KEYS).map(key);
  const compiled = o.ixs || [ix(3, [0, 1], [1, 2, 3]), ix(4, [0, 2], [9])];
  const tx = { feePayer: keys[0], recentBlockhash: o.bh || "BH1", signatures: [{ publicKey: keys[0], signature: o.signed ? Buffer.alloc(64, 1) : null }],
    serializeMessage: () => Buffer.from("M:" + (o.tag || "x") + tx.recentBlockhash), verifySignatures: () => true, serialize: () => Buffer.alloc(o.size || 300),
    compileMessage: () => ({ staticAccountKeys: keys, compiledInstructions: compiled, header: o.header || { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 }, recentBlockhash: tx.recentBlockhash, addressTableLookups: [] }) };
  return tx;
};

// ---- summary ----
{ const s = R.summariseMessage(fakeTx());
  t.ok("summary: blockhash, fee payer, account list, header, size", s.blockhash === "BH1" && s.feePayer === "PAYER" && s.accountKeys.length === 5 && s.header.numRequiredSignatures === 1 && s.sizeBytes === 300);
  t.ok("summary: instructions resolve accounts to public keys, with data length and fingerprint", s.instructions.length === 2 && s.instructions[0].programId === "PROG1" && s.instructions[0].accounts.join() === "PAYER,A" && s.instructions[0].dataBytes === 3 && /^[0-9a-f]{8}$/.test(s.instructions[0].dataHash) && s.instructions[0].dataHexPrefix === "010203"); }
t.ok("summary of something unreadable reports an error instead of throwing", !!R.summariseMessage({}).error);

// ---- diff ----
const D = (a, b) => R.diffMessages(R.summariseMessage(a), R.summariseMessage(b));
{ const d = D(fakeTx(), fakeTx());
  t.ok("identical messages: reported identical, not unexpected", d.comparable && d.messageIdentical === true && d.unexpected === false && d.notes.length === 0); }
{ const d = D(fakeTx(), fakeTx({ bh: "BH2" }));
  t.ok("only the blockhash differs: reported exactly, flagged", d.changes.blockhash.after === "BH2" && d.unexpected === true && d.changes.instructionsAdded.length === 0 && !d.changes.feePayer); }
{ const added = ix(3, [0], [7, 7]);
  const d = D(fakeTx(), fakeTx({ ixs: [added, ix(3, [0, 1], [1, 2, 3]), ix(4, [0, 2], [9])], size: 340 }));
  t.ok("an instruction added by the wallet is named, with its data, and flagged", d.unexpected && d.changes.instructionsAdded.length === 1 && d.changes.instructionsAdded[0].dataHexPrefix === "0707" && d.changes.instructionCount.after === 3 && /ADDED/.test(d.notes.join()));
  t.ok("size change is reported", d.changes.sizeBytes.before === 300 && d.changes.sizeBytes.after === 340);
  t.ok("an insertion at the front is not mistaken for every instruction changing", d.changes.instructionsRemoved.length === 0 && d.changes.instructionOrderChanged === false); }
{ const d = D(fakeTx(), fakeTx({ ixs: [ix(3, [0, 1], [1, 2, 3])] }));
  t.ok("a removed instruction is flagged", d.changes.instructionsRemoved.length === 1 && /REMOVED/.test(d.notes.join())); }
{ const d = D(fakeTx(), fakeTx({ ixs: [ix(4, [0, 2], [9]), ix(3, [0, 1], [1, 2, 3])] }));
  t.ok("same instructions in a different ORDER are flagged as an order change", d.changes.instructionOrderChanged === true && d.unexpected && d.changes.instructionsAdded.length === 0); }
{ const d = D(fakeTx(), fakeTx({ ixs: [ix(3, [0, 1], [1, 2, 4]), ix(4, [0, 2], [9])] }));
  t.ok("changed instruction DATA is detected (one removed, one added)", d.changes.instructionsAdded.length === 1 && d.changes.instructionsRemoved.length === 1 && d.changes.instructionsAdded[0].dataHexPrefix === "010204"); }
{ const d = D(fakeTx(), fakeTx({ keys: ["PAYER", "B", "A", "PROG1", "PROG2"], ixs: [ix(3, [0, 2], [1, 2, 3]), ix(4, [0, 1], [9])] }));
  t.ok("a pure re-ordering of the account list is reported as that, with the operation itself identical", d.changes.accountOrderChanged === true && d.changes.instructionsAdded.length === 0 && d.changes.instructionsRemoved.length === 0 && d.unexpected === true); }
{ const d = D(fakeTx(), fakeTx({ keys: ["OTHER", "A", "B", "PROG1", "PROG2"], ixs: [ix(3, [0, 1], [1, 2, 3]), ix(4, [0, 2], [9])] }));
  t.ok("a different fee payer is called out in capitals", d.changes.feePayer.after === "OTHER" && /FEE PAYER CHANGED/.test(d.notes.join())); }
{ const d = D(fakeTx(), fakeTx({ keys: [...KEYS, "NEW"] }));
  t.ok("an added account is listed", d.changes.accountKeysAdded.join() === "NEW"); }
t.ok("an uncomparable pair says so instead of claiming equality", R.diffMessages(null, {}).comparable === false && R.diffMessages({ error: "x" }, {}).unexpected === null);

// ---- finalizeTimeline arithmetic ----
{ const tl = { heightAtSignRequest: 1000, heightAtSignRequestAt: "2026-01-01T00:00:00.000Z", heightAtSubmit: 1215, heightAtSubmitAt: "2026-01-01T00:00:59.000Z",
    refreshedBeforeSigning: true, previousLastValidBlockHeight: 541, previousBlockhashAcquiredAt: "2026-01-01T00:00:00.000Z", lastValidBlockHeight: 566, blockhashAcquiredAt: "2026-01-01T00:00:05.000Z",
    signingRequestedAt: "2026-01-01T00:00:10.000Z", signedAt: "2026-01-01T00:01:01.000Z", submissionErrorAt: "2026-01-01T00:01:03.000Z" };
  const d = R.finalizeTimeline(tl);
  t.ok("block rate from the two height readings", d.blocksPerSecond.fromHeightReadings === 3.64);
  t.ok("block rate from the blockhash refresh pair", d.blocksPerSecond.fromBlockhashRefresh === 5);
  t.ok("estimated blockhash lifetime = 150 blocks / measured rate", d.estimatedBlockhashLifetimeSeconds === 41.2);
  t.ok("wait inside the wallet, and later gaps, in ms", d.signRequestToSignedMs === 51000 && d.signedToSubmissionErrorMs === 2000);
  t.ok("blocks left at request and blocks past expiry", d.blocksLeftAtSignRequest === 566 - 1000 && d.blocksPastExpiryAtSubmit === 1215 - 566); }
{ const d = R.finalizeTimeline({}); t.ok("finalize tolerates a missing record", d.blocksPerSecond.fromHeightReadings === null && d.estimatedBlockhashLifetimeSeconds === null); }

// ---- end to end through signSendConfirm ----
const conn = (o = {}) => ({ rpcEndpoint: "https://api.devnet.solana.com", isBlockhashValid: async () => ({ value: true }), getBlockHeight: async () => { await new Promise((r) => setTimeout(r, 5)); return 100; },
  sendRawTransaction: async (b) => { o.sent?.push(b.toString()); throw new Error("stop"); }, getSignatureStatuses: async () => ({ value: [null] }) });
{ const tx = fakeTx(); let e;
  try { await R.signSendConfirm({ connection: conn(), transaction: tx, signTransaction: async (x) => { await new Promise((r) => setTimeout(r, 60)); x.signatures[0].signature = Buffer.alloc(64, 1); return Object.assign(x, { serialize: () => Buffer.from("WIRE") }); } }); } catch (x) { e = x; }
  const tl = e.details.timeline;
  t.ok("msFromSignRequestToSigned is the real wait (not the blockhash age)", tl.msFromSignRequestToSigned >= 55 && tl.msFromSignRequestToSigned < 1000 && tl.msFromSignRequestToSigned === tl.derived.signRequestToSignedMs);
  t.ok("every height reading carries a timestamp and round-trip time", /T/.test(tl.heightAtSignRequestAt) && typeof tl.heightAtSignRequestRttMs === "number" && /T/.test(tl.heightAtSubmitAt) && typeof tl.heightAtSubmitRttMs === "number");
  t.ok("submission timing points are recorded", !!tl.submitStartedAt && !!tl.submissionErrorAt && !!tl.logsFetchedAt);
  t.ok("reviewed and signed message summaries are both in the report, identical here", tl.reviewedMessage.instructions.length === 2 && tl.signedMessage.instructions.length === 2 && tl.signedMessageDiff.messageIdentical === true);
  t.ok("derived block of numbers is attached to the failure report", !!e.details.timeline.derived && R.describeError(e).timeline.derived.blocksPerSecond !== undefined); }
// a wallet that changes the message: flagged (console.warn + report), NOT blocked, NOT corrected
{ const warns = []; const w = console.warn; console.warn = (...a) => warns.push(a);
  const tx = fakeTx(); const sent = []; let e;
  try { await R.signSendConfirm({ connection: conn({ sent }), transaction: tx, signTransaction: async () => Object.assign(fakeTx({ ixs: [ix(3, [0], [5]), ix(3, [0, 1], [1, 2, 3]), ix(4, [0, 2], [9])], signed: true }), { serialize: () => Buffer.from("WALLET-WIRE") }) }); } catch (x) { e = x; }
  console.warn = w;
  t.ok("changed message: the flag is in the report with the exact added instruction", e.details.timeline.signedMessageDiff.unexpected === true && e.details.timeline.signedMessageDiff.changes.instructionsAdded.length === 1);
  t.ok("changed message: a console warning was raised", warns.some((a) => /differs from the one that was reviewed/.test(String(a[0]))));
  t.ok("changed message: behaviour unchanged — the wallet's bytes were still the ones submitted (not blocked, not rewritten)", sent.join() === "WALLET-WIRE"); }
// success path hands the timeline back
{ const c = conn(); c.sendRawTransaction = async () => "SIG"; c.getSignatureStatuses = async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }); c.getBlockHeight = async () => 100;
  const r = await R.signSendConfirm({ connection: c, transaction: fakeTx(), signTransaction: async (x) => Object.assign(x, { serialize: () => Buffer.from("W") }) });
  t.ok("success returns signature, status and the timeline", r.signature === "SIG" && !!r.timeline.signedMessageDiff && !!r.timeline.derived); }
// guards
{ const lib = fs.readFileSync("src/lib/txRunner.js", "utf8").replace(/\/\/.*$/gm, "");
  t.ok("still exactly one wallet request and one strict submission serialize", (lib.match(/await signTransaction\(/g) || []).length === 1 && (lib.match(/signed\.serialize\(\)/g) || []).length === 1);
  t.ok("no new RPC method introduced (height reads only use getBlockHeight)", (lib.match(/connection\.getBlockHeight/g) || []).length === 1);
  t.ok("the diff/summary functions assign nothing onto the transaction", !/tx\.(recentBlockhash|signatures|feePayer|instructions)\s*=[^=]/.test(lib.slice(lib.indexOf("export function summariseMessage"), lib.indexOf("const rate ="))));
  t.ok("refresh logic untouched except one diagnostic timestamp field", (lib.match(/previousBlockhashAcquiredAt/g) || []).length >= 2 && /tx\.recentBlockhash = latest\.blockhash;/.test(lib)); }
process.exit(t.done("signingTimeline (MOCKED)") ? 1 : 0);
