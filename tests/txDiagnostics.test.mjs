// Transaction decoder tests with a FAKE message/connection shaped like web3.js's MessageV0. No RPC,
// wallet, SDK or chain: these prove the decoding/comparison logic only, not real Raydium transactions.
import { loadSrc, makeRunner } from "./load.mjs";
const D = await loadSrc("lib/txDiagnostics.js", "");
const t = makeRunner();
const k = (name) => ({ toBase58: () => name });
const le = (n, bytes = 8) => { const a = []; let v = BigInt(n); for (let i = 0; i < bytes; i++) { a.push(Number(v & 255n)); v >>= 8n; } return a; };
const INIT = [175, 175, 109, 31, 13, 152, 155, 237];
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", SYS = "11111111111111111111111111111111", CPMM = "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW", WSOL = "So11111111111111111111111111111111111111112";
const seed = Array.from("abc").map((c) => c.charCodeAt(0));
const WRAP = 2_039_280n + 465_000_000n;
// static keys: 0 wallet,1 tempWsol,2 tokenAcct,3 SYS,4 TOKEN,5 CPMM ; ALT keys 6..24
const names = ["WALLET", "TEMPW", "TOKACCT", SYS, TOKEN, CPMM];
const altKeys = Array.from({ length: 19 }, (_, i) => (i === 3 ? "TOKENMINT" : i === 4 ? WSOL : `ALT${i}`));
const all = [...names, ...altKeys].map(k);
const mkMsg = ({ amountA = 900_000_000_000n, amountB = 465_000_000n, mintOrder = "tokenFirst", idxOut = [], wrap = WRAP } = {}) => {
  const create = [...INIT, ...le(amountA), ...le(amountB), ...le(0)];
  // CPMM account list: wallet, config, authority, pool, mintA, mintB, lpMint, ...
  const idx = [0, 6, 7, 8, mintOrder === "tokenFirst" ? 9 : 10, mintOrder === "tokenFirst" ? 10 : 9, 11, 2, 1, 12, 13, 14, 15, 16, 17, 4, 4, 4, 3, 3];
  return {
    staticAccountKeys: all.slice(0, 6),
    addressTableLookups: [{ accountKey: k("ALTTABLE"), writableIndexes: [0, 1, 2], readonlyIndexes: [3, 4, ...idxOut] }],
    getAccountKeys: () => ({ length: all.length, get: (i) => all[i] }),
    isAccountSigner: (i) => i === 0,
    isAccountWritable: (i) => i < 3 || i >= 6 && i < 12,
    compiledInstructions: [
      { programIdIndex: 3, accountKeyIndexes: [0, 1], data: Uint8Array.from([3, 0, 0, 0, ...Array(32).fill(7), ...le(3), ...seed, ...le(wrap), ...le(165), ...Array(32).fill(9)]) },
      { programIdIndex: 4, accountKeyIndexes: [1, 9], data: Uint8Array.from([1]) },
      { programIdIndex: 5, accountKeyIndexes: idx, data: Uint8Array.from(create) },
      { programIdIndex: 4, accountKeyIndexes: [1, 0, 0], data: Uint8Array.from([9]) },
    ],
  };
};
// ALT mints: token = ALT3 (index 9 overall), WSOL = ALT4
const addrs = () => altKeys.map(k);
const conn = (o = {}) => ({
  getAddressLookupTable: async () => o.noTable ? { value: null } : ({ value: { state: { addresses: o.short ? addrs().slice(0, 3) : addrs(), deactivationSlot: o.deactivated ? 5n : 18446744073709551615n, lastExtendedSlot: 10, authority: null } } }),
  getAccountInfo: async () => o.noTable ? null : ({ owner: k(o.badOwner ? "Other" : "AddressLookupTab1e1111111111111111111111111") }),
  getMinimumBalanceForRentExemption: async () => { if (o.rentThrows) throw new Error("rent rpc down"); return o.rent ?? 2_039_280; },
  getFeeForMessage: async () => { if (o.feeThrows) throw new Error("fee rpc down"); return { value: o.feeNull ? null : 5000 }; },
});
const tx = (m) => ({ version: 0, message: m, serialize: () => new Uint8Array(759) });
// CPMM account index 3 (pool) is overall key 8; index 6 (LP mint) is overall key 11; 9 = token mint, 10 = WSOL
const exp = { mint: "TOKENMINT", tokenRaw: 900_000_000_000n, solRaw: 465_000_000n, poolId: all[8].toBase58(), lpMint: all[11].toBase58() };
const run = (o = {}, c = {}, e = exp) => D.describeTransaction(conn(c), tx(mkMsg(o)), { expectedProgramId: CPMM, expected: e });

{ const r = await run();
  t.ok("decodes all four instructions with their roles", r.instructions.length === 4 && /createAccountWithSeed/.test(r.instructions[0].kind) && /initializeAccount/.test(r.instructions[1].kind) && /CPMM: initialize/.test(r.instructions[2].kind) && /closeAccount/.test(r.instructions[3].kind));
  t.ok("wrapped-SOL funding and pool amounts decoded exactly", r.instructions[0].lamports === String(WRAP) && r.instructions[2].amountMaxA === "900000000000" && r.instructions[2].amountMaxB === "465000000");
  t.ok("matching inputs -> no consistency problems", r.consistencyProblems.length === 0);
  t.ok("account metas carry signer/writable/source; the wallet is the only signer", r.instructions[2].accounts[0].signer === true && r.instructions[2].accounts.filter((a) => a.signer).length === 1 && r.instructions[2].accounts[6].source === "lookup-table");
  t.ok("the LP mint is labelled as created by this transaction (the 'Unknown' incoming asset)", /LP mint \(created by this transaction\)/.test(r.instructions[2].accountRoles[6]));
  t.ok("lookup table: exists, owned by the ALT program, active, indexes in range", r.lookupTables[0].exists && r.lookupTables[0].ownerIsLookupTableProgram && r.lookupTables[0].active && r.lookupTables[0].allIndexesInRange);
  t.ok("lookup entries resolved to addresses; counts add up", r.lookupTables[0].resolvedReadonly.includes("TOKENMINT") && r.accountKeyCounts.total === 25 && r.accountKeyCounts.static === 6);
  t.ok("fee estimate recorded", r.rpcFeeEstimate.ok === true && r.rpcFeeEstimate.lamports === 5000 && r.serializedBytes === 759); }
{ const r = await run({ amountA: 1n }); t.ok("token amount mismatch is reported", r.consistencyProblems.some((p) => /Token amount/.test(p))); }
{ const r = await run({ amountB: 1n }); t.ok("SOL amount mismatch is reported", r.consistencyProblems.some((p) => /SOL amount/.test(p))); }
{ const r = await run({}, {}, { ...exp, mint: "OTHER" }); t.ok("wrong token mint is reported", r.consistencyProblems.some((p) => /selected/.test(p))); }
{ const r = await run({ mintOrder: "wsolFirst" }); t.ok("mint order swapped: amounts are not compared against the wrong side", r.consistencyProblems.length > 0); }
{ const r = await run({}, { short: true }); t.ok("out-of-range lookup index is flagged", r.lookupTables[0].allIndexesInRange === false && r.lookupTables[0].outOfRangeIndexes.length > 0); }
{ const r = await run({}, { deactivated: true }); t.ok("deactivated table is flagged", r.lookupTables[0].active === false); }
{ const r = await run({}, { badOwner: true }); t.ok("table owned by the wrong program is flagged", r.lookupTables[0].ownerIsLookupTableProgram === false); }
{ const r = await run({}, { noTable: true }); t.ok("missing table is reported (never throws)", r.lookupTables[0].exists === false); }
{ const r = await run({}, { feeThrows: true }); t.ok("fee estimate failure is recorded, not hidden", r.rpcFeeEstimate.ok === false && /fee rpc down/.test(r.rpcFeeEstimate.error)); }
{ const r = await run({}, { feeNull: true }); t.ok("null fee estimate is recorded as not ok", r.rpcFeeEstimate.ok === false); }
{ const r = await D.describeTransaction(conn(), { version: "legacy" }, {}); t.ok("a non-V0 / malformed transaction yields an error field, not an exception", typeof r.error === "string"); }
{ // Regression: a real failure report showed the SDK funding the wrapped-SOL account with deposit + 754475, while the
  // diagnostic assumed a hard-coded rent of 2039280 and raised a "wrongly funded" alarm. (Which rent the Devnet RPC
  // actually reports was not captured in that report; the check must follow the RPC rather than a constant.)
  const r = await run({ wrap: 465_000_000n + 754_475n }, { rent: 754_475 });
  t.ok("wrapped-SOL funding is judged against the RPC's CURRENT rent minimum (no false alarm when rent changed)", r.consistencyProblems.length === 0 && r.rentMinimumForTokenAccount === "754475"); }
{ const r = await run({}, { rent: 754_475 }); t.ok("funding that doesn't match the RPC's rent minimum is still reported", r.consistencyProblems.some((p) => /wrapped-SOL account is funded/.test(p) && /rent minimum of 754475/.test(p))); }
{ const r = await run({ wrap: 1n }, { rentThrows: true }); t.ok("if the rent minimum can't be read the funding comparison is skipped, not guessed; the rest still runs", r.rentMinimumForTokenAccount === null && !r.consistencyProblems.some((p) => /wrapped-SOL/.test(p))); }
process.exit(t.done("txDiagnostics (fake message)") ? 1 : 0);
