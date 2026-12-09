// BALNEX-owned compute budget (Stage 1). Pure logic, no imports, so it runs in plain Node tests.
//
// Why: Phantom silently prepends its own ComputeBudget instructions (limit 800,000, price 100,000 microLamports) to an
// unsigned transaction that has none, which raised the fee from ~5,000 to ~85,000 lamports after the user had reviewed
// it. When BALNEX supplies the instructions itself, the fee is known and shown before the wallet opens.
//
// The instruction layouts below are the ComputeBudget program's own (limit: tag 2 + u32 LE, price: tag 3 + u64 LE) and
// the order matches the pinned Raydium SDK 0.2.87-alpha `addComputeBudget` (price first, only when > 0; then limit).

export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const LAMPORTS_PER_SIGNATURE = 5000;
export const MAX_COMPUTE_UNITS = 1_400_000; // Solana's per-transaction ceiling
export const MIN_COMPUTE_UNITS = 50_000;
export const MARGIN_PERCENT = 25; // headroom above what the simulation consumed
export const BUDGET_INSTRUCTION_UNITS = 600; // the budget instructions themselves run too (2 x ~150, rounded up)
export const DEFAULT_UNITS_PER_INSTRUCTION = 200_000; // what the runtime assumes when no limit instruction exists

// Devnet priority fee BALNEX asks for. The pool transaction carries an EXPLICIT SetComputeUnitPrice(0) before the limit, so
// the priority fee is exactly 0 lamports and Phantom sees a price instruction and adds none (verified on Phantom Android with a
// sign-only test: limit-only was changed by the wallet, price 0 + limit and price 1 + limit came back byte-identical).
export const PRIORITY_MICROLAMPORTS = 0;
// Absolute ceiling on the TOTAL network fee (base + priority) of a BALNEX pool transaction. Enforced before the wallet opens
// and again on what the wallet returns.
export const MAX_NETWORK_FEE_LAMPORTS = 10_000;

const keyStr = (k) => k?.toBase58?.() ?? String(k);

// limit = ceil(simulated units x (100 + margin) / 100) + the budget instructions' own cost, within [MIN, MAX].
export function limitFromSimulation(unitsConsumed, { marginPercent = MARGIN_PERCENT } = {}) {
  const used = Number(unitsConsumed);
  if (!Number.isFinite(used) || used <= 0) {
    throw new Error("The simulation didn't report how many compute units the transaction uses, so no limit can be set safely.");
  }
  if (used > MAX_COMPUTE_UNITS) throw new Error(`The transaction needs ${used} compute units, more than Solana allows (${MAX_COMPUTE_UNITS}).`);
  const raw = Math.ceil((used * (100 + marginPercent)) / 100) + BUDGET_INSTRUCTION_UNITS;
  return Math.min(MAX_COMPUTE_UNITS, Math.max(MIN_COMPUTE_UNITS, raw));
}

const u32le = (n) => {
  const b = new Uint8Array(5);
  b[0] = 2;
  new DataView(b.buffer).setUint32(1, n, true);
  return b;
};
const u64le = (n) => {
  const b = new Uint8Array(9);
  b[0] = 3;
  new DataView(b.buffer).setBigUint64(1, BigInt(n), true);
  return b;
};

// Plain descriptions of the instructions to prepend: [price, limit], price first. The price is ALWAYS present (even 0) unless
// the caller passes explicitPrice:false (only the diagnostic's limit-only variant does). The caller wraps them as TransactionInstructions.
export function budgetInstructionSpecs({ units, microLamports = PRIORITY_MICROLAMPORTS, explicitPrice = true }) {
  if (!Number.isInteger(units) || units <= 0 || units > MAX_COMPUTE_UNITS) throw new Error("Invalid compute unit limit.");
  if (!Number.isInteger(microLamports) || microLamports < 0) throw new Error("Invalid priority fee.");
  const specs = [];
  if (explicitPrice || microLamports > 0) specs.push({ kind: "price", programId: COMPUTE_BUDGET_PROGRAM_ID, data: u64le(microLamports) });
  specs.push({ kind: "limit", programId: COMPUTE_BUDGET_PROGRAM_ID, data: u32le(units) });
  return specs;
}

// Reads the compute budget out of a compiled message: { limit, microLamports, instructionCount, budgetInstructionCount }.
export function readBudget(message) {
  const keys = (message.staticAccountKeys ?? message.accountKeys ?? []).map(keyStr);
  let limit = null;
  let price = 0n;
  let budgetCount = 0;
  let others = 0;
  const budgetTags = []; // [{ index, tag }] in message order; lets callers check exactly [price at 0, limit at 1]
  let position = -1;
  for (const ix of message.compiledInstructions ?? []) {
    position += 1;
    if (keys[ix.programIdIndex] !== COMPUTE_BUDGET_PROGRAM_ID) {
      others += 1;
      continue;
    }
    budgetCount += 1;
    const d = Uint8Array.from(ix.data);
    budgetTags.push({ index: position, tag: d[0], bytes: d.length });
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (d[0] === 2 && d.length >= 5) limit = dv.getUint32(1, true);
    if (d[0] === 3 && d.length >= 9) price = dv.getBigUint64(1, true);
  }
  const effectiveLimit = limit ?? Math.min(MAX_COMPUTE_UNITS, DEFAULT_UNITS_PER_INSTRUCTION * others);
  return { limit, effectiveLimit, microLamports: price, budgetInstructionCount: budgetCount, otherInstructionCount: others, budgetTags };
}

// True only for exactly two compute-budget instructions: SetComputeUnitPrice (tag 3, 9 bytes) at index 0 then SetComputeUnitLimit (tag 2, 5 bytes) at index 1.
export function hasExactPriceThenLimit(budget) {
  const t = budget?.budgetTags ?? [];
  return t.length === 2 && t[0].index === 0 && t[0].tag === 3 && t[0].bytes === 9 && t[1].index === 1 && t[1].tag === 2 && t[1].bytes === 5;
}

// The fee the cluster charges for this exact message: 5,000 per signature + ceil(price x limit / 1e6).
export function feeFromMessage(message) {
  const b = readBudget(message);
  const signatures = message.header?.numRequiredSignatures ?? 1;
  const baseFee = LAMPORTS_PER_SIGNATURE * signatures;
  const priorityFee = Number((b.microLamports * BigInt(b.effectiveLimit) + 999_999n) / 1_000_000n);
  return { baseFee, priorityFee, total: baseFee + priorityFee, signatures, ...b, microLamports: Number(b.microLamports) };
}

// Each cost shown once. The simulated outflow is everything that left the wallet (deposit + pool fee + new-account
// rent + network fee); rent is what remains after the other three are taken out, so nothing is counted twice.
export function costBreakdown({ deposit, poolFee, outflow, baseFee, priorityFee, networkFee, balance }) {
  const fee = networkFee ?? baseFee + priorityFee;
  const rent = typeof outflow === "number" ? Math.max(0, outflow - deposit - poolFee - fee) : 0;
  return {
    deposit,
    poolFee,
    rent,
    baseFee: baseFee ?? null,
    priorityFee: priorityFee ?? null,
    networkFee: fee,
    total: deposit + poolFee + rent + fee,
    balance,
    simulatedOutflow: typeof outflow === "number" ? outflow : null,
  };
}
