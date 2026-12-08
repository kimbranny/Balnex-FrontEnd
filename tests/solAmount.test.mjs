// MOCKED / pure logic (no RPC, no wallet, no transaction is built or sent). Shared SOL amount validation and the locks that
// use it: the validator itself, Add Liquidity's SOL-side check, the transaction builders' last-line refusal, and source
// guards proving the buttons AND the handlers apply the rule on every SOL-dependent workflow.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";
const t = makeRunner();
const S = await loadSrc("lib/solAmount.js");
const SOLSRC = fs.readFileSync("src/lib/solAmount.js", "utf8").replace(/^export /gm, "");
const CBSRC = fs.readFileSync("src/lib/computeBudget.js", "utf8").replace(/^export /gm, "");
const L = 1_000_000_000n;

// ---- 1-4: empty, zero, negative, invalid ----
const bad = (txt, kind, o) => { const r = S.parseSolAmount(txt, o); return r.ok === false && r.kind === kind && typeof r.message === "string" && r.message.length > 0; };
t.ok("empty input is rejected (not defaulted)", bad("", "empty") && bad("   ", "empty") && bad(undefined, "empty") && bad(null, "empty"));
t.ok("zero is rejected in every spelling", ["0", "0.0", "00", "0.000000000", ".0", "0."].every((x) => bad(x, "zero")));
t.ok("negative is rejected", ["-1", "-0.5", "-0", "-.5", " -2"].every((x) => bad(x, "negative")));
t.ok("malformed / invalid characters rejected", ["abc", "1e3", "1E-3", "+1", "1,5", "1.2.3", ".", "0x10", "1 000", "Infinity", "NaN", "１２", "1_0", "1.5SOL", "$1"].every((x) => bad(x, "invalid")));
t.ok("more than 9 decimals rejected, 9 accepted", bad("0.0000000001", "decimals") && S.parseSolAmount("0.000000001").lamports === 1n);
t.ok("minimum enforced when one is given", bad("0.5", "below_min", { minLamports: L }) && S.parseSolAmount("1", { minLamports: L }).ok);

// ---- 5: valid, exact (no floating point) ----
t.ok("valid amounts become exact lamports", S.parseSolAmount("1").lamports === L && S.parseSolAmount("0.1").lamports === 100_000_000n && S.parseSolAmount("2.5").lamports === 2_500_000_000n && S.parseSolAmount(".5").lamports === 500_000_000n && S.parseSolAmount(" 3 ").lamports === 3n * L);
t.ok("classic float traps are exact: 0.1+0.2 style values and 1.000000001", S.parseSolAmount("0.3").lamports === 300_000_000n && S.parseSolAmount("1.000000001").lamports === 1_000_000_001n && S.parseSolAmount("123456789.123456789").lamports === 123456789123456789n);
t.ok("a very large amount stays exact (BigInt), and is then caught by the balance check", S.parseSolAmount("99999999999999999999").lamports === 99999999999999999999n * L);
t.ok("lamportsToSolText round-trips", S.lamportsToSolText(1_500_000_000n) === "1.5" && S.lamportsToSolText(1n) === "0.000000001" && S.lamportsToSolText(5n * L) === "5");

// ---- 6-7: balance and fees ----
{ const e = S.evaluateSolAmount("2", { balanceLamports: 1n * L, reserveLamports: 5_000_000n });
  t.ok("amount above the balance: blocked with a clear message", !e.canProceed && e.kind === "exceeds_balance" && /more than your balance/.test(e.message) && /1 SOL/.test(e.message)); }
{ const e = S.evaluateSolAmount("0.999", { balanceLamports: 1n * L, reserveLamports: 5_000_000n });
  t.ok("amount that leaves too little for fees: blocked and explained", !e.canProceed && e.kind === "insufficient_fees" && /fees/.test(e.message) && e.lamports === 999_000_000n); }
{ const e = S.evaluateSolAmount("0.5", { balanceLamports: 1n * L, reserveLamports: 5_000_000n });
  t.ok("affordable valid amount is allowed", e.canProceed && e.lamports === 500_000_000n && e.message === ""); }
{ const e = S.evaluateSolAmount("0.995", { balanceLamports: 1n * L, reserveLamports: 5_000_000n });
  t.ok("exactly balance minus reserve is allowed; one lamport more is not", e.canProceed && !S.evaluateSolAmount("0.995000001", { balanceLamports: 1n * L, reserveLamports: 5_000_000n }).canProceed); }
t.ok("known fees are added to the reserve", !S.evaluateSolAmount("0.9", { balanceLamports: 1n * L, feeLamports: 150_000_000n }).canProceed && S.evaluateSolAmount("0.8", { balanceLamports: 1n * L, feeLamports: 150_000_000n }).canProceed);
t.ok("unknown balance blocks (never assumed sufficient)", S.evaluateSolAmount("0.1", { balanceLamports: null }).kind === "balance_unknown" && !S.evaluateSolAmount("0.1", { balanceLamports: undefined }).canProceed);
t.ok("a disconnected wallet still requires a valid amount, but not a balance", S.evaluateSolAmount("0.1", { requireBalance: false }).canProceed && !S.evaluateSolAmount("", { requireBalance: false }).canProceed && !S.evaluateSolAmount("-1", { requireBalance: false }).canProceed);

// ---- 8-9: clearing and rapid changes (the check is a pure function of the text, so state can't go stale) ----
{ const opts = { balanceLamports: 1n * L, reserveLamports: 5_000_000n };
  const seq = ["1", "", "0", "0.5", "-", "0.5", "5", "0.2", "0.", "0.25"];
  const results = seq.map((x) => S.evaluateSolAmount(x, opts).canProceed);
  t.ok("valid -> cleared -> zero -> valid -> ... : enabled only for the valid entries, immediately", results.join() === [false, false, false, true, false, true, false, true, false, true].join(), results.join()); }
{ const opts = { balanceLamports: 1n * L, reserveLamports: 5_000_000n }; let last;
  for (let i = 0; i <= 2000; i++) last = S.evaluateSolAmount(i % 2 ? "0.1" : "x", opts);
  t.ok("2,000 rapid alternations: the verdict always matches the latest text only", last.canProceed === false && S.evaluateSolAmount("0.1", opts).canProceed); }

// ---- 10: alternative handlers / builders ----
t.ok("assertPositiveLamports accepts only positive integers", S.assertPositiveLamports(5n) === 5n && S.assertPositiveLamports(7) === 7n);
t.ok("assertPositiveLamports refuses 0, negative, NaN, fractions, strings, undefined, null", [0n, -1n, 0, -5, NaN, 1.5, "5", undefined, null, {}, Infinity].every((v) => { try { S.assertPositiveLamports(v); return false; } catch (e) { return e.kind === "invalid_amount"; } }));

const rayPrelude = `class StageError extends Error{constructor(s,m,d){super(m);this.stage=s;this.details=d}};const PublicKey=class{};const TransactionInstruction=class{};\n${CBSRC}\n${SOLSRC}`;
const RAY = await loadSrc("lib/raydium.js", rayPrelude);
const CLASSIC = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
for (const [label, sol, tok] of [["zero SOL", 0n, 5n], ["negative SOL", -1n, 5n], ["missing SOL", undefined, 5n], ["string SOL", "1", 5n], ["NaN SOL", NaN, 5n], ["zero tokens", 1n, 0n]]) {
  let called = false, err = null;
  const ray = { cpmm: { createPool: async () => { called = true; } }, api: { getCpmmConfigs: async () => { called = true; return []; } } };
  try { await RAY.prepareCreatePool(ray, { mintInfo: { programId: CLASSIC, mint: "M", decimals: 6 }, tokenRaw: tok, solRaw: sol }); } catch (e) { err = e; }
  t.ok(`prepareCreatePool refuses ${label} before any SDK/network call`, err?.stage === "prepare" && err.details.submitted === false && called === false);
}
for (const [label, v] of [["zero", 0n], ["negative", -3n], ["missing", undefined]]) {
  let touched = false, err = null;
  const ray = new Proxy({}, { get() { touched = true; return undefined; } });
  try { await RAY.prepareAddLiquidity(ray, { poolId: "P", inputRaw: v, baseIn: true, slippagePercent: 1, sdk: {} }); } catch (e) { err = e; }
  t.ok(`prepareAddLiquidity refuses ${label} amount before reading the pool`, err?.stage === "prepare" && err.details.submitted === false && touched === false);
}

// ---- Add Liquidity's SOL side (the typed side may be the token; the SOL side is then derived) ----
const A = await loadSrc("lib/addLiquidity.js");
const sides = { A: { isSol: false, mint: "TOK", decimals: 6, symbol: "TOK" }, B: { isSol: true, mint: "SOL", decimals: 9, symbol: "SOL" } };
const bal = { sol: 5n * L, tokens: { TOK: 1_000_000_000n } };
const base = { sides, baseIn: true, capInRaw: 0n, capOtherRaw: 0n, balances: bal };
{ const r = A.validateAdd({ ...base, inputRaw: 1_000_000n, otherRaw: 0n, capOtherRaw: 0n });
  t.ok("derived SOL side of zero is blocked even though the typed token amount is positive", !r.ok && r.problems.some((p) => p.kind === "missing_sol_amount")); }
{ const r = A.validateAdd({ ...base, inputRaw: 1_000_000n, otherRaw: 1n * L, capOtherRaw: 1n * L });
  t.ok("a positive SOL side that the wallet can afford passes", r.ok); }
{ const r = A.validateAdd({ ...base, inputRaw: 1_000_000n, otherRaw: 9n * L, capOtherRaw: 9n * L });
  t.ok("SOL side above the balance: blocked with the explanation", !r.ok && r.problems[0].kind === "insufficient_sol" && /Not enough SOL/.test(r.problems[0].message)); }
{ const r = A.validateAdd({ ...base, inputRaw: 1_000_000n, otherRaw: 4_995_000_000n, capOtherRaw: 4_995_000_000n });
  t.ok("SOL side that leaves less than the fee reserve: blocked", !r.ok && /kept for fees/.test(r.problems[0].message)); }
{ const r = A.validateAdd({ ...base, sides: { A: sides.B, B: sides.A }, baseIn: true, inputRaw: 0n, otherRaw: 1_000_000n });
  t.ok("typed SOL side of zero is blocked too", !r.ok && r.problems.some((p) => p.kind === "missing_sol_amount")); }
t.ok("Add Liquidity amount parsing: empty / zero / negative / invalid / too many decimals", ["empty", "zero", "negative", "invalid", "decimals"].join() === ["", "0", "-1", "1e3", "0.0000000001"].map((x) => A.parseAmount(x, 9).kind).join());

// ---- source guards: buttons AND handlers, on every SOL-dependent workflow ----
const pool = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
const add = fs.readFileSync("src/components/AddLiquidity.jsx", "utf8");
const raySrc = fs.readFileSync("src/lib/raydium.js", "utf8");
t.ok("Create Pool: there is no default SOL amount (state starts empty)", /const \[solAmount, setSolAmount\] = useState\(""\)/.test(pool));
t.ok("Create Pool: 'Review pool cost' is disabled while the amount is blocked", /disabled=\{busy \|\| Boolean\(poolBlock\)\} onClick=\{handleReviewPool\}/.test(pool));
t.ok("Create Pool: the block reason is shown to the user", /data-testid="pool-block-reason"/.test(pool));
t.ok("Create Pool: the handler refuses on its own (not only the button)", /async function handleReviewPool\(\) \{[\s\S]*?if \(poolBlock\) \{\s*setError\(poolBlock\);\s*return;/.test(pool));
t.ok("Create Pool: the builder re-parses with the shared validator before building", /const solParsed = parseSolAmount\(solAmount\);\s*if \(!solParsed\.ok\) throw new StageError/.test(pool) && !/toRawUnits\(solAmount/.test(pool));
t.ok("Create Pool: validated again right before the wallet is asked to sign", /assertPositiveLamports\(active\.solRaw, "SOL amount"\)/.test(pool));
t.ok("Create Pool: Confirm is disabled when the balance can't cover the total", /disabled=\{busy \|\| BigInt\(plan\.cost\.balance\) < BigInt\(Math\.ceil\(plan\.cost\.total\)\) \+ BUFFER_LAMPORTS\} onClick=\{handleConfirmPool\}/.test(pool));
t.ok("Create Pool: uses the exact-lamport balance, not the float SOL figure", /const \{ lamports: walletLamports[^}]*\} = useSolBalance\(\)/.test(pool) && !/\bsol: walletSol\b/.test(pool));
t.ok("Add Liquidity: the review button depends on a valid estimate (parsed amount + validateAdd)", /const canReview = Boolean\(estimate\?\.pair\) && !blockedMessage/.test(add));
t.ok("Add Liquidity: the review handler re-parses the amount itself", /const reparsed = typed \? parseAmount\(amountText, typed\.decimals\) : null;\s*if \(!reparsed\?\.ok\)/.test(add) && /inputRaw: reparsed\.raw/.test(add));
t.ok("Add Liquidity: the approve handler re-validates before signing", /const recheck = validateAdd\(/.test(add));
t.ok("Add Liquidity: an empty amount shows a reason", /data-testid="add-block-reason"/.test(add));
t.ok("builders refuse non-positive amounts (create pool, add liquidity)", /requirePositiveAmounts\(\[\["token amount", tokenRaw\], \["SOL amount", solRaw\]\]\)/.test(raySrc) && /requirePositiveAmounts\(\[\["amount", inputRaw\]\]\)/.test(raySrc));
t.ok("Remove Liquidity is NOT touched by this rule (it takes a percentage, no SOL amount)", !/solAmount|parseSolAmount|evaluateSolAmount/.test(fs.readFileSync("src/components/RemoveLiquidity.jsx", "utf8")));
t.ok("solAmount.js is pure (no imports)", !/^import /m.test(fs.readFileSync("src/lib/solAmount.js", "utf8")));
process.exit(t.done("solAmount (MOCKED)") ? 1 : 0);
