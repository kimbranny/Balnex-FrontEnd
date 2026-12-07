// Shared SOL amount validation. Pure (no imports), exact integer math in lamports: no floating point is ever used.
//
// Used by every place a user types a SOL amount (Create Pool, Add Liquidity) and again inside the handlers and
// transaction builders, so a disabled button is never the only protection. There is deliberately NO default amount:
// an empty input is "empty", never a silently substituted value.

export const LAMPORTS_PER_SOL_BIG = 1_000_000_000n;
export const SOL_DECIMALS = 9;
// Smallest amount that can be spent at all. A product-defined minimum can be passed as `minLamports`.
export const MIN_SOL_LAMPORTS = 1n;

export function lamportsToSolText(lamports) {
  const v = BigInt(lamports);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / LAMPORTS_PER_SOL_BIG;
  const frac = (abs % LAMPORTS_PER_SOL_BIG).toString().padStart(SOL_DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

const MESSAGES = {
  empty: "Enter a SOL amount to continue.",
  zero: "The SOL amount must be greater than zero.",
  negative: "The SOL amount can't be negative.",
  invalid: "Enter a valid SOL amount using digits and one decimal point (for example 0.5).",
  decimals: `SOL supports at most ${SOL_DECIMALS} decimal places.`,
};

// text -> { ok: true, lamports } | { ok: false, kind, message }
// kinds: empty | negative | invalid | decimals | zero | below_min
export function parseSolAmount(text, { minLamports = MIN_SOL_LAMPORTS } = {}) {
  if (typeof text !== "string" && typeof text !== "number") return { ok: false, kind: "empty", message: MESSAGES.empty };
  const value = String(text).trim();
  if (value === "") return { ok: false, kind: "empty", message: MESSAGES.empty };
  if (value.startsWith("-")) return { ok: false, kind: "negative", message: MESSAGES.negative };
  // Digits with at most one decimal point. Rejects "1e3", "+1", "1,5", "0x10", "1 000", "Infinity", "NaN", ".".
  if (!/^\d*\.?\d*$/.test(value) || value === ".") return { ok: false, kind: "invalid", message: MESSAGES.invalid };
  const [whole = "0", fraction = ""] = value.split(".");
  if (fraction.length > SOL_DECIMALS) return { ok: false, kind: "decimals", message: MESSAGES.decimals };
  const lamports = BigInt(whole || "0") * LAMPORTS_PER_SOL_BIG + BigInt((fraction + "0".repeat(SOL_DECIMALS)).slice(0, SOL_DECIMALS) || "0");
  if (lamports <= 0n) return { ok: false, kind: "zero", message: MESSAGES.zero };
  if (lamports < BigInt(minLamports)) {
    return { ok: false, kind: "below_min", message: `The minimum SOL amount is ${lamportsToSolText(minLamports)} SOL.` };
  }
  return { ok: true, lamports };
}

// Is this amount affordable? `feeLamports` = known network/pool fees; `reserveLamports` = SOL that must stay in the wallet.
// -> { ok: true } | { ok: false, kind: "balance_unknown" | "exceeds_balance" | "insufficient_fees", message, needed? }
export function checkSolSpend({ amountLamports, balanceLamports, feeLamports = 0n, reserveLamports = 0n }) {
  if (balanceLamports === null || balanceLamports === undefined) {
    return { ok: false, kind: "balance_unknown", message: "Waiting for your SOL balance…" };
  }
  const balance = BigInt(balanceLamports);
  const amount = BigInt(amountLamports);
  if (amount > balance) {
    return { ok: false, kind: "exceeds_balance", message: `That's more than your balance: you have ${lamportsToSolText(balance)} SOL and entered ${lamportsToSolText(amount)} SOL.` };
  }
  const keep = BigInt(feeLamports) + BigInt(reserveLamports);
  const needed = amount + keep;
  if (needed > balance) {
    return {
      ok: false,
      kind: "insufficient_fees",
      needed,
      message: `Not enough SOL left for fees: ${lamportsToSolText(amount)} SOL plus ${lamportsToSolText(keep)} SOL kept for network fees and rent needs ${lamportsToSolText(needed)} SOL, and you have ${lamportsToSolText(balance)} SOL.`,
    };
  }
  return { ok: true };
}

// One call for UI and handlers: parse, then (when a balance is known to matter) check affordability.
// `requireBalance: false` = the wallet isn't connected yet; the amount itself must still be valid.
// -> { canProceed, lamports, kind, message }
export function evaluateSolAmount(text, { balanceLamports, feeLamports = 0n, reserveLamports = 0n, minLamports = MIN_SOL_LAMPORTS, requireBalance = true } = {}) {
  const parsed = parseSolAmount(text, { minLamports });
  if (!parsed.ok) return { canProceed: false, lamports: null, kind: parsed.kind, message: parsed.message };
  if (!requireBalance) return { canProceed: true, lamports: parsed.lamports, kind: null, message: "" };
  const spend = checkSolSpend({ amountLamports: parsed.lamports, balanceLamports, feeLamports, reserveLamports });
  if (!spend.ok) return { canProceed: false, lamports: parsed.lamports, kind: spend.kind, message: spend.message };
  return { canProceed: true, lamports: parsed.lamports, kind: null, message: "" };
}

// For handlers and transaction builders: throws (with `.kind`) unless a raw SOL amount is a positive integer.
export function assertPositiveLamports(raw, label = "SOL amount") {
  let ok = false;
  try {
    ok = typeof raw === "bigint" ? raw > 0n : typeof raw === "number" ? Number.isSafeInteger(raw) && raw > 0 : false;
  } catch {
    ok = false;
  }
  if (!ok) {
    const err = new Error(`The ${label} is missing or isn't greater than zero. Nothing was sent.`);
    err.kind = "invalid_amount";
    throw err;
  }
  return BigInt(raw);
}
