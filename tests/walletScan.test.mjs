// Wallet token scan tests. EVERYTHING HERE IS MOCKED (fake RPC methods returning hand-built jsonParsed shapes).
// They verify the scanning/validation LOGIC only; they do not prove any real RPC provider returns these shapes
// for real Token-2022 mints, or that real wallets behave this way.
import { loadSrc, makeRunner } from "./load.mjs";

const S = await loadSrc("lib/walletScan.js", "");
const t = makeRunner();

const SPL = "SPL_PROGRAM", T22 = "T22_PROGRAM", WALLET = "WALLET1";
const PROGRAMS = [
  { id: SPL, standard: "spl", label: "SPL Token", parsedProgram: "spl-token" },
  { id: T22, standard: "token-2022", label: "Token-2022", parsedProgram: "spl-token-2022" },
];
const acct = (mint, amount, { owner = SPL, program = "spl-token", decimals = 6, wallet = WALLET, state = "initialized", type = "account" } = {}) => ({
  account: { owner, data: { program, parsed: { type, info: { mint, owner: wallet, state, tokenAmount: { amount: String(amount), decimals } } } } },
});
const mintAcc = (decimals = 6, { owner = SPL, program = "spl-token", extensions, type = "mint", supply = "1000" } = {}) => ({
  owner, data: { program, parsed: { type, info: { decimals, supply, isInitialized: true, mintAuthority: "AUTH", freezeAuthority: null, ...(extensions ? { extensions } : {}) } } },
});

function fakeConn({ spl = [], t22 = [], mints = {}, splErr, t22Err, failBatches = [], shortBatch = false } = {}) {
  const calls = { batches: [] };
  let n = 0;
  return {
    calls,
    getParsedTokenAccountsByOwner: async (_o, { programId }) => {
      if (programId === SPL) { if (splErr) throw new Error(splErr); return { value: spl }; }
      if (t22Err) throw new Error(t22Err);
      return { value: t22 };
    },
    getMultipleParsedAccounts: async (keys) => {
      calls.batches.push(keys.length);
      const i = n++;
      if (failBatches.includes(i)) throw new Error("429 rate limited");
      if (shortBatch) return { value: keys.slice(1).map((k) => mints[k] ?? null) };
      return { value: keys.map((k) => mints[k] ?? null) };
    },
  };
}
const scan = (conn) => S.scanWalletTokens(conn, WALLET, { programs: PROGRAMS, timeoutMs: 200 });

// >100 mints -> multiple batches, nothing lost
{
  const mints = {}, spl = [];
  for (let i = 0; i < 230; i += 1) { mints[`M${i}`] = mintAcc(); spl.push(acct(`M${i}`, 5)); }
  const conn = fakeConn({ spl, mints });
  const r = await scan(conn);
  t.ok("230 mints produce 3 batches of <=100", JSON.stringify(conn.calls.batches) === "[100,100,30]");
  t.ok("all 230 tokens returned and verified", r.tokens.length === 230 && r.tokens.every((x) => x.mintCheck === "ok") && r.complete);
}
// one failed batch, others fine
{
  const mints = {}, spl = [];
  for (let i = 0; i < 150; i += 1) { mints[`M${i}`] = mintAcc(); spl.push(acct(`M${i}`, 5)); }
  const r = await scan(fakeConn({ spl, mints, failBatches: [0] }));
  const bad = r.tokens.filter((x) => x.mintCheck === "unavailable");
  t.ok("failed batch keeps every token listed", r.tokens.length === 150 && bad.length === 100);
  t.ok("other batch still verified", r.tokens.filter((x) => x.mintCheck === "ok").length === 50);
  t.ok("unavailable tokens have no authority info and management disabled", bad.every((x) => x.mintAuthority === null && x.manageNote.length > 0));
  t.ok("partial scan is reported, not complete", !r.complete && r.issues.some((m) => /batch of 100/.test(m)));
}
// short/incomplete response treated as batch failure
{
  const r = await scan(fakeConn({ spl: [acct("A", 1)], mints: { A: mintAcc() }, shortBatch: true }));
  t.ok("incomplete response -> unavailable", r.tokens[0].mintCheck === "unavailable" && !r.complete);
}
// classic + Token-2022
{
  const r = await scan(fakeConn({
    spl: [acct("A", 2500000)],
    t22: [acct("B", 7, { owner: T22, program: "spl-token-2022", decimals: 2 })],
    mints: { A: mintAcc(6), B: mintAcc(2, { owner: T22, program: "spl-token-2022", extensions: [{ extension: "transferFee" }, { extension: "metadataPointer" }] }) },
  }));
  const a = r.tokens.find((x) => x.mint === "A"), b = r.tokens.find((x) => x.mint === "B");
  t.ok("classic SPL: standard, balance, decimals, manageable", a.standard === "spl" && a.raw === 2500000n && a.uiAmount === 2.5 && a.decimals === 6 && a.manageNote === "");
  t.ok("Token-2022: standard, balance, decimals", b.standard === "token-2022" && b.raw === 7n && b.decimals === 2 && b.programId === T22);
  t.ok("Token-2022 extensions listed", b.extensions.join() === "transferFee,metadataPointer");
  t.ok("Token-2022 management disabled with explanation", /Token-2022/.test(b.manageNote) && b.mintCheck === "ok");
}
// duplicate token accounts for one mint
{
  const r = await scan(fakeConn({ spl: [acct("A", 10), acct("A", 5, { state: "frozen" }), acct("A", 0)], mints: { A: mintAcc() } }));
  t.ok("duplicate accounts aggregate into one entry", r.tokens.length === 1 && r.tokens[0].raw === 15n && r.tokens[0].accounts === 3 && r.tokens[0].frozenAccounts === 1);
}
// same mint claimed under both programs -> not merged, marked invalid
{
  const r = await scan(fakeConn({ spl: [acct("A", 10)], t22: [acct("A", 4, { owner: T22, program: "spl-token-2022" })], mints: { A: mintAcc() } }));
  t.ok("mint under two programs is invalid and unmanageable", r.tokens.length === 1 && r.tokens[0].mintCheck === "invalid" && r.tokens[0].manageNote.length > 0 && r.tokens[0].raw === 10n);
}
// incorrect ownership
{
  const r = await scan(fakeConn({
    spl: [acct("EVIL", 9, { owner: "OTHER_PROGRAM" }), acct("A", 3)],
    mints: { A: mintAcc(6, { owner: "OTHER_PROGRAM" }) },
  }));
  t.ok("token account owned by wrong program is skipped", !r.tokens.some((x) => x.mint === "EVIL") && r.issues.some((m) => /skipped/.test(m)));
  t.ok("mint owned by wrong program is invalid, authorities not trusted", r.tokens[0].mintCheck === "invalid" && r.tokens[0].mintAuthority === null && r.tokens[0].manageNote.length > 0);
}
// wrong parsed program label / wrong account owner field
{
  const r = await scan(fakeConn({ spl: [acct("A", 1, { program: "spl-token-2022" }), acct("B", 1, { wallet: "SOMEONE_ELSE" })], mints: {} }));
  t.ok("mismatched decode program / foreign owner skipped", r.tokens.length === 0);
}
// mint decimals mismatch, missing mint, wrong mint type
{
  const r = await scan(fakeConn({ spl: [acct("A", 1, { decimals: 6 }), acct("B", 1), acct("C", 1)], mints: { A: mintAcc(9), C: mintAcc(6, { type: "account" }) } }));
  t.ok("decimals mismatch / missing mint / wrong type are invalid", r.tokens.length === 3 && r.tokens.every((x) => x.mintCheck === "invalid"));
}
// zero balances and invalid accounts
{
  const r = await scan(fakeConn({
    spl: [acct("Z", 0), acct("U", 5, { state: "uninitialized" }), acct("N", "abc"), acct("D", 1, { decimals: 1.5 }), { account: null }, null, acct("", 1), acct("T", 1, { type: "mint" })],
    mints: { Z: mintAcc() },
  }));
  t.ok("zero balance kept (callers filter), invalid entries skipped without throwing", r.tokens.length === 1 && r.tokens[0].mint === "Z" && r.tokens[0].raw === 0n);
}
// network errors
{
  const r = await scan(fakeConn({ spl: [acct("A", 1)], mints: { A: mintAcc() }, t22Err: "boom" }));
  t.ok("Token-2022 listing failure keeps classic tokens", r.tokens.length === 1 && !r.fatal && !r.complete && r.issues.some((m) => /Token-2022/.test(m)));
  const f = await scan(fakeConn({ splErr: "down", t22Err: "down" }));
  t.ok("both programs failing is fatal with no tokens", f.fatal && f.tokens.length === 0);
  const hang = { getParsedTokenAccountsByOwner: () => new Promise(() => {}), getMultipleParsedAccounts: async () => ({ value: [] }) };
  const h = await scan(hang);
  t.ok("hung RPC times out instead of waiting forever", h.fatal && h.issues.some((m) => /timed out/.test(m)));
}
// no tokens at all
{
  const r = await scan(fakeConn());
  t.ok("empty wallet is complete and not fatal", r.tokens.length === 0 && r.complete && !r.fatal);
}
// names are never read from chain data
{
  const m = mintAcc(); m.data.parsed.info.name = "USDC"; m.data.parsed.info.symbol = "USDC";
  const r = await scan(fakeConn({ spl: [acct("FAKE", 1)], mints: { FAKE: m } }));
  t.ok("scanner never returns name/symbol (identity is the mint address only)", !("name" in r.tokens[0]) && !("symbol" in r.tokens[0]));
}
t.done();
