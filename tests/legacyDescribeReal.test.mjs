// REAL @solana/web3.js, NO network: a real legacy Transaction must be describable (the 'addressTableLookups' exception) and
// priced through a real compiled Message. Skipped locally where web3.js isn't fully installed; CI runs it.
import { createRequire } from "node:module";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
let W3;
try { W3 = createRequire(process.cwd() + "/package.json")("@solana/web3.js"); if (!W3.TransactionMessage) throw new Error("incomplete"); }
catch { console.log("SKIPPED legacyDescribeReal: @solana/web3.js is not fully installed here (CI runs it)"); process.exit(0); }
globalThis.__W3 = W3;
const pre = "const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = globalThis.__W3;";
const D = await loadSrc("lib/txDiagnostics.js", "");
const R = await loadSrc("lib/txRunner.js", pre);
const payer = W3.Keypair.generate().publicKey, to = W3.Keypair.generate().publicKey;
const tx = new W3.Transaction({ feePayer: payer, recentBlockhash: W3.Keypair.generate().publicKey.toBase58() }).add(W3.SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports: 1 }));
let feeArg;
const conn = { getFeeForMessage: async (m) => { feeArg = m; return { value: 5000 }; }, getMinimumBalanceForRentExemption: async () => 2039280, getAddressLookupTable: async () => ({ value: null }), getAccountInfo: async () => null };
const r = await D.describeTransaction(conn, tx, {});
t.ok("real legacy Transaction: describeTransaction does not throw", !r.error, r.error);
t.ok("real legacy Transaction: version legacy, no lookup tables, instruction decoded", r.version === "legacy" && r.lookupTables.length === 0 && r.instructions.length === 1);
t.ok("real legacy Transaction: unsigned size measured", typeof r.serializedBytes === "number" && r.serializedBytes > 0, JSON.stringify(r.serializeError));
t.ok("real legacy Transaction: fee estimate present", r.rpcFeeEstimate?.ok === true);
t.ok("estimateNetworkFee hands the RPC a real compiled Message", (await R.estimateNetworkFee(conn, tx)) === 5000 && typeof feeArg?.serialize === "function");
process.exit(t.done("legacyDescribeReal (real web3.js, no network)") ? 1 : 0);
