import { loadSrc, makeRunner } from "./load.mjs";

// Fixtures mimic the jsonParsed shape returned by getParsedTokenAccountsByOwner.
// They exist only for these tests; production code reads real RPC data.
const R = await loadSrc("lib/reclaim.js");
const t = makeRunner();

const OWNER = "OwnerWa11et1111111111111111111111111111111111";
const OTHER = "SomeoneE1se1111111111111111111111111111111111";
const MINT = "Mint111111111111111111111111111111111111111";
const RENT = 2039280;

const info = (over = {}) => ({
  isNative: false,
  mint: MINT,
  owner: OWNER,
  state: "initialized",
  tokenAmount: { amount: "0", decimals: 9, uiAmount: 0, uiAmountString: "0" },
  ...over,
});
const entry = (over = {}, address = "Acct1", programId = R.TOKEN_PROGRAM, lamports = RENT) => ({
  address,
  programId,
  lamports,
  info: info(over),
});
const classify = (e, extra = {}) => R.classifyTokenAccount(e, { owner: OWNER, ...extra });
const mentions = (c, text) => c.reasons.some((r) => r.includes(text));

// --- eligible ----------------------------------------------------------------------------
{
  const c = classify(entry());
  t.ok("empty initialized account is eligible", c.eligible && c.reasons.length === 0);
  t.ok("eligible keeps real rent lamports", c.lamports === RENT);
  t.ok("program label for SPL Token", c.programLabel === "SPL Token");
  t.ok("no caution by default", c.caution === null);
}

// --- balance -----------------------------------------------------------------------------
{
  const c = classify(entry({ tokenAmount: { amount: "5", decimals: 0, uiAmount: 5, uiAmountString: "5" } }));
  t.ok("account with a balance is ineligible", !c.eligible && mentions(c, "still holds 5 tokens"));
  t.ok("ineligible account reports 0 caution", c.caution === null);
  const bad = classify(entry({ tokenAmount: { amount: "abc" } }));
  t.ok("unreadable balance is ineligible", !bad.eligible && mentions(bad, "balance couldn't be read"));
  const missing = classify(entry({ tokenAmount: undefined }));
  t.ok("missing balance is ineligible", !missing.eligible);
  const huge = classify(entry({ tokenAmount: { amount: "18446744073709551615", uiAmountString: "18.4" } }));
  t.ok("u64-max balance handled without float loss", !huge.eligible);
}

// --- state -------------------------------------------------------------------------------
t.ok("frozen account is ineligible", mentions(classify(entry({ state: "frozen" })), "frozen"));
t.ok("uninitialized account is ineligible", !classify(entry({ state: "uninitialized" })).eligible);
t.ok("missing state is ineligible", !classify(entry({ state: undefined })).eligible);

// --- authorities -------------------------------------------------------------------------
t.ok("delegate set -> ineligible", mentions(classify(entry({ delegate: OTHER, delegatedAmount: { amount: "0" } })), "delegate"));
t.ok("close authority = someone else -> ineligible", mentions(classify(entry({ closeAuthority: OTHER })), "close authority"));
{
  const c = classify(entry({ closeAuthority: OWNER }));
  t.ok("close authority = owner stays eligible", c.eligible && c.notes.some((n) => n.includes("close authority")));
}
t.ok("account owned by someone else -> ineligible", mentions(classify(entry({ owner: OTHER })), "isn't owned"));

// --- Token-2022 extensions ---------------------------------------------------------------
{
  const e = (extensions) => entry({ extensions }, "Acct22", R.TOKEN_2022_PROGRAM);
  const ok = classify(e([{ extension: "immutableOwner" }, { extension: "memoTransfer", state: { requireIncomingTransferMemos: false } }]));
  t.ok("safe Token-2022 extensions stay eligible", ok.eligible && ok.programLabel === "Token-2022");
  t.ok("nonTransferableAccount is allowed", classify(e([{ extension: "nonTransferableAccount" }])).eligible);
  t.ok("transferFeeAmount with 0 withheld is allowed", classify(e([{ extension: "transferFeeAmount", state: { withheldAmount: 0 } }])).eligible);
  const withheld = classify(e([{ extension: "transferFeeAmount", state: { withheldAmount: 42 } }]));
  t.ok("transferFeeAmount with fees withheld is ineligible", !withheld.eligible && mentions(withheld, "withheld"));
  t.ok("transferFeeAmount with unknown withheld is ineligible", !classify(e([{ extension: "transferFeeAmount" }])).eligible);
  const unknown = classify(e([{ extension: "confidentialTransferAccount" }]));
  t.ok("unrecognised extension is ineligible with its name", !unknown.eligible && mentions(unknown, "confidentialTransferAccount"));
  t.ok("a bad extension blocks even alongside a safe one", !classify(e([{ extension: "immutableOwner" }, { extension: "weirdNewThing" }])).eligible);
}

// --- native / wrapped SOL ----------------------------------------------------------------
{
  const c = classify(entry({ isNative: true, tokenAmount: { amount: "0", uiAmountString: "0" } }));
  t.ok("empty wrapped-SOL account is eligible with a note", c.eligible && c.notes.some((n) => n.includes("Wrapped SOL")));
  const funded = classify(entry({ isNative: true, tokenAmount: { amount: "1000000", uiAmountString: "0.001" } }));
  t.ok("wrapped SOL holding SOL is ineligible", !funded.eligible);
}

// --- malformed / defensive ---------------------------------------------------------------
t.ok("missing info is ineligible", !R.classifyTokenAccount({ address: "A", programId: R.TOKEN_PROGRAM, lamports: RENT }, { owner: OWNER }).eligible);
t.ok("undefined entry is ineligible", !R.classifyTokenAccount(undefined, { owner: OWNER }).eligible);
t.ok("zero rent is ineligible (unreadable)", !classify(entry({}, "A", R.TOKEN_PROGRAM, 0)).eligible);
t.ok("non-integer rent is ineligible", !classify(entry({}, "A", R.TOKEN_PROGRAM, 1.5)).eligible);
t.ok("several problems are all reported", classify(entry({ state: "frozen", delegate: OTHER, tokenAmount: { amount: "9", uiAmountString: "9" } })).reasons.length === 3);
t.ok("unknown program labelled honestly", R.programLabel("Nope") === "Unknown program");

// --- caution for launch/pool tokens ------------------------------------------------------
{
  const c = classify(entry(), { protectedMints: new Set([MINT]) });
  t.ok("protected mint stays eligible but flagged", c.eligible && !!c.caution);
  const s = R.summarizeScan([c, classify(entry({}, "Acct2"))].map((x, i) => ({ ...x, address: `A${i}` })));
  t.ok("flagged account starts unselected", s.defaultSelected.length === 1 && s.defaultSelected[0] === "A1");
  t.ok("flagged account still counted in recoverable total", s.totalLamports === RENT * 2);
  const bad = classify(entry({ tokenAmount: { amount: "1", uiAmountString: "1" } }), { protectedMints: new Set([MINT]) });
  t.ok("caution is not attached to ineligible accounts", bad.caution === null);
}

// --- summary / totals --------------------------------------------------------------------
{
  const list = R.classifyAll(
    [
      entry({}, "A1"),
      entry({ tokenAmount: { amount: "3", uiAmountString: "3" } }, "A2"),
      entry({}, "A3", R.TOKEN_2022_PROGRAM, 2074080),
    ],
    { owner: OWNER }
  );
  const s = R.summarizeScan(list);
  t.ok("summary splits eligible/ineligible", s.eligible.length === 2 && s.ineligible.length === 1);
  t.ok("total is the sum of real account lamports", s.totalLamports === RENT + 2074080);
  t.ok("sumLamports of a subset", R.sumLamports([s.eligible[0]]) === RENT);
  t.ok("empty scan -> zero", R.summarizeScan([]).totalLamports === 0 && R.summarizeScan(R.classifyAll(undefined)).eligible.length === 0);
}

// --- lamports formatting -----------------------------------------------------------------
t.ok("lamportsToSol 2039280", R.lamportsToSol(2039280) === "0.00203928");
t.ok("lamportsToSol whole SOL", R.lamportsToSol(2_000_000_000) === "2");
t.ok("lamportsToSol zero", R.lamportsToSol(0) === "0");
t.ok("lamportsToSol 1 lamport", R.lamportsToSol(1) === "0.000000001");
t.ok("lamportsToSol bad input -> 0", R.lamportsToSol(undefined) === "0" && R.lamportsToSol(NaN) === "0");

// --- batching ----------------------------------------------------------------------------
{
  const ids = (n) => Array.from({ length: n }, (_, i) => `A${i}`);
  t.ok("no accounts -> no batches", R.planBatches([]).length === 0);
  t.ok("1 account -> 1 batch", R.planBatches(ids(1)).length === 1);
  t.ok("exactly one full batch", R.planBatches(ids(R.CLOSE_BATCH_SIZE)).length === 1);
  const b = R.planBatches(ids(R.CLOSE_BATCH_SIZE + 1));
  t.ok("one over -> 2 batches (20 + 1)", b.length === 2 && b[0].length === 20 && b[1].length === 1);
  const flat = R.planBatches(ids(47)).flat();
  t.ok("batching preserves every address in order", flat.length === 47 && flat.every((a, i) => a === `A${i}`));
  t.ok("no batch exceeds the size", R.planBatches(ids(101), 7).every((x) => x.length <= 7));
  t.ok("batch size constant stays conservative", R.CLOSE_BATCH_SIZE <= 25);
  const objs = ids(45).map((address) => ({ address }));
  const grouped = R.planBatches(objs);
  t.ok("batching works on account objects too (20/20/5)", grouped.length === 3 && grouped[2].length === 5 && grouped[0][0] === objs[0]);
}

process.exit(t.done("reclaim eligibility (fixtures; not live on-chain data)") ? 1 : 0);
