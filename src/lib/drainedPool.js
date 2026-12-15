// Independent proof that a Raydium CPMM pool was created and then WITHDRAWN to zero, for resolving a drained pool's lifecycle lock.
// Pure logic: no network, no web3.js. The server (server/lifecycleLock.js) fetches RAW finalized JSON-RPC transactions and hands them here.
//
// Why this exists: a zero LP supply alone proves nothing. LP tokens can be BURNED without withdrawing the underlying assets, which
// would leave the liquidity stranded in the vaults. So "drained" is only accepted when ALL of this holds, at finalized commitment:
//   1. the pool is the recorded pool for the recorded token, created by the recorded wallet (identity, derived addresses and program
//      ownership are already proven by evaluatePool; creator, mint and LP mint are re-checked here against the record);
//   2. LP mint supply is 0, pool.lp_supply - LP mint supply is exactly the documented 100, and the recorded wallet holds 0 LP;
//   3. the ORIGINAL creation transaction (fetched separately) is a finalized CPMM `initialize` for this pool by this wallet. It is
//      identity evidence only: it is never counted as withdrawal evidence;
//   4. the LP mint's COMPLETE finalized history accounts for all of its supply: every transaction that burned LP is a real CPMM
//      `withdraw` for this pool (inner SPL burn of the exact amount, vault decreases equal to what the destination accounts
//      received); every transaction that minted LP is a CPMM `initialize`/`deposit`; and the net of all changes equals the current
//      supply. A burn outside `withdraw`, or history that doesn't add up (pruned, truncated, unreadable), is refused;
//   5. the vaults hold only documented residual dust: after the final withdrawal burning L of S = L + 100 LP, the program leaves at most
//      ceil(100 * vault / S) of each asset (the locked 100 LP's share, rounded up) on top of accrued protocol/fund/creator fees.
// Anything missing, ambiguous, unreadable or inconsistent returns { ok:false, why, detail }: the caller keeps the lock.
import { LOCKED_LP, WSOL } from "./poolEvidence.js";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN_PROGRAMS = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM];
// Anchor discriminators sha256("global:<name>")[0..8] of the CPMM instructions.
export const CPMM_DISC = {
  initialize: [175, 175, 109, 31, 13, 152, 155, 237],
  deposit: [242, 35, 198, 137, 82, 225, 242, 182],
  withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
};
export const VERIFICATION_VERSION = "drained-pool-v1";
export const RESOLUTION_NOTE = "Pool created and liquidity withdrawal independently verified; no active liquidity remains.";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));
export function decodeBase58(text) {
  if (typeof text !== "string") return null;
  let n = 0n;
  for (const ch of text) {
    const v = INDEX.get(ch);
    if (v === undefined) return null;
    n = n * 58n + v;
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 255n));
    n >>= 8n;
  }
  let zeros = 0;
  for (const ch of text) {
    if (ch !== "1") break;
    zeros += 1;
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}
const u64At = (data, off) => {
  if (!data || data.length < off + 8) return null;
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(data[off + i]);
  return v;
};
const hasDisc = (data, disc) => data.length >= 8 && disc.every((b, i) => data[i] === b);
const ceilDiv = (a, b) => (a + b - 1n) / b;
const no = (why, detail = "") => ({ ok: false, why, detail: String(detail).slice(0, 200) });

// A raw `getTransaction` result (encoding "json", maxSupportedTransactionVersion 0) as plain data, or { problem }.
export function parseTransaction(raw) {
  const msg = raw?.transaction?.message;
  const meta = raw?.meta;
  if (!msg || !meta || !Array.isArray(msg.accountKeys) || !Array.isArray(msg.instructions)) return { problem: "metadata_missing" };
  if (!Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) return { problem: "token_balances_missing" };
  const keys = [...msg.accountKeys.map((k) => (typeof k === "string" ? k : k?.pubkey)), ...(meta.loadedAddresses?.writable || []), ...(meta.loadedAddresses?.readonly || [])];
  if (keys.some((k) => typeof k !== "string" || !k)) return { problem: "account_keys_unreadable" };
  const compile = (ix) => {
    const data = decodeBase58(ix?.data);
    const program = keys[ix?.programIdIndex];
    const accounts = Array.isArray(ix?.accounts) ? ix.accounts.map((i) => keys[i]) : null;
    if (!data || !program || !accounts || accounts.some((a) => typeof a !== "string")) return null;
    return { program, accounts, data };
  };
  const ixs = msg.instructions.map(compile);
  if (ixs.some((x) => !x)) return { problem: "instruction_unreadable" };
  let inner = null; // null = the node did not record inner instructions (burns/mints can't be proven)
  if (Array.isArray(meta.innerInstructions)) {
    inner = new Map();
    for (const group of meta.innerInstructions) {
      const list = (group?.instructions || []).map(compile);
      if (list.some((x) => !x) || !Number.isInteger(group?.index)) return { problem: "inner_instruction_unreadable" };
      inner.set(group.index, [...(inner.get(group.index) || []), ...list]);
    }
  }
  const balances = (list) => {
    const m = new Map();
    for (const b of list) {
      if (!Number.isInteger(b?.accountIndex) || typeof b?.mint !== "string") return null;
      let amount;
      try {
        amount = BigInt(b.uiTokenAmount?.amount);
      } catch {
        return null;
      }
      m.set(b.accountIndex, { mint: b.mint, amount });
    }
    return m;
  };
  const pre = balances(meta.preTokenBalances);
  const post = balances(meta.postTokenBalances);
  if (!pre || !post) return { problem: "token_balances_unreadable" };
  const required = Number(msg.header?.numRequiredSignatures);
  if (!Number.isInteger(required) || required < 1) return { problem: "header_missing" };
  return {
    signature: Array.isArray(raw.transaction.signatures) ? raw.transaction.signatures[0] : null,
    slot: Number.isSafeInteger(raw.slot) ? raw.slot : null,
    failed: Boolean(meta.err),
    keys,
    signers: new Set(keys.slice(0, required)),
    ixs,
    inner,
    pre,
    post,
  };
}

// Per-account change of one mint's balance within a transaction (an account absent on one side counts as 0 there).
function deltas(t, mint) {
  const out = new Map();
  for (const side of [t.pre, t.post]) {
    for (const [index, b] of side) if (b.mint === mint) out.set(index, 0n);
  }
  for (const index of out.keys()) {
    const before = t.pre.get(index);
    const after = t.post.get(index);
    out.set(index, (after?.mint === mint ? after.amount : 0n) - (before?.mint === mint ? before.amount : 0n));
  }
  return { byIndex: out, total: [...out.values()].reduce((a, b) => a + b, 0n) };
}
const balanceAt = (side, index) => side.get(index)?.amount ?? 0n;

// Sum of SPL Burn(8)/BurnChecked(15) or MintTo(7)/MintToChecked(14) amounts on `mint` made inside top-level instruction `i`.
function innerTokenOps(t, i, tags, mint, mintPos, accountPos) {
  const list = t.inner?.get(i) || [];
  let sum = 0n;
  const accounts = [];
  for (const ix of list) {
    if (!TOKEN_PROGRAMS.includes(ix.program) || !tags.includes(ix.data[0]) || ix.accounts[mintPos] !== mint) continue;
    sum += u64At(ix.data, 1) ?? 0n;
    accounts.push(ix.accounts[accountPos]);
  }
  return { sum, accounts };
}
// Every Burn/MintTo of `mint` anywhere in the transaction (top level or inner) -- used so nothing hides outside the CPMM instruction.
function allTokenOps(t, tags, mint, mintPos) {
  const all = [...t.ixs, ...[...(t.inner?.values() || [])].flat()];
  return all.filter((ix) => TOKEN_PROGRAMS.includes(ix.program) && tags.includes(ix.data[0]) && ix.accounts[mintPos] === mint);
}

// One transaction that BURNED LP: must be a real CPMM withdraw of this pool. Returns { ok:true, withdrawal } or { ok:false, why, detail }.
function verifyWithdraw(t, ctx, lp, label) {
  const found = t.ixs.map((ix, i) => ({ ix, i })).filter(({ ix }) => ix.program === ctx.programId && hasDisc(ix.data, CPMM_DISC.withdraw) && ix.accounts[2] === ctx.poolId);
  if (found.length !== 1) return no("lp_burned_outside_withdraw", `${label}: LP was burned but the transaction holds ${found.length} CPMM withdraw instructions for this pool (needs exactly 1)`);
  const { ix, i } = found[0];
  const a = ix.accounts;
  if (a.length < 14 || ix.data.length !== 32) return no("withdraw_malformed", `${label}: withdraw instruction has an unexpected shape`);
  const [owner, authority, , ownerLp, dest0, dest1, vault0, vault1, , , mint0, mint1, lpMint] = a;
  if (authority !== ctx.authority || vault0 !== ctx.vaultA || vault1 !== ctx.vaultB || mint0 !== ctx.mintA || mint1 !== ctx.mintB || lpMint !== ctx.lpMint) {
    return no("withdraw_accounts_mismatch", `${label}: withdraw names an authority, vault, mint or LP mint that isn't this pool's`);
  }
  if (!t.signers.has(owner)) return no("withdraw_not_signed_by_owner", `${label}: the withdraw owner did not sign`);
  const amount = u64At(ix.data, 8);
  if (!(amount > 0n)) return no("withdraw_amount_invalid", `${label}: withdraw amount is zero`);
  if (lp.total !== -amount) return no("lp_burned_outside_withdraw", `${label}: LP supply change ${lp.total} differs from the withdraw amount -${amount}`);
  const ownerLpIndex = t.keys.indexOf(ownerLp);
  if (ownerLpIndex < 0 || lp.byIndex.get(ownerLpIndex) !== -amount) return no("lp_burned_outside_withdraw", `${label}: the owner's LP account did not lose exactly the withdraw amount`);
  if (!t.inner) return no("inner_instructions_missing", `${label}: the node did not record inner instructions, so the LP burn can't be proven`);
  const burn = innerTokenOps(t, i, [8, 15], ctx.lpMint, 1, 0);
  if (burn.sum !== amount || burn.accounts.some((acc) => acc !== ownerLp)) return no("lp_burned_outside_withdraw", `${label}: the SPL burn inside the withdraw is not exactly the withdraw amount from the owner's LP account`);
  if (allTokenOps(t, [8, 15], ctx.lpMint, 1).length !== (t.inner.get(i) || []).filter((x) => TOKEN_PROGRAMS.includes(x.program) && [8, 15].includes(x.data[0]) && x.accounts[1] === ctx.lpMint).length) {
    return no("lp_burned_outside_withdraw", `${label}: an additional LP burn exists outside the withdraw instruction`);
  }
  const vaultIndex = (v) => t.keys.indexOf(v);
  const iA = vaultIndex(vault0);
  const iB = vaultIndex(vault1);
  const iD0 = t.keys.indexOf(dest0);
  const iD1 = t.keys.indexOf(dest1);
  if (iA < 0 || iB < 0 || iD0 < 0 || iD1 < 0) return no("withdraw_accounts_mismatch", `${label}: vault or destination account missing from the transaction`);
  const vaultPre = { a: balanceAt(t.pre, iA), b: balanceAt(t.pre, iB) };
  const vaultPost = { a: balanceAt(t.post, iA), b: balanceAt(t.post, iB) };
  const paid = { a: vaultPre.a - vaultPost.a, b: vaultPre.b - vaultPost.b };
  const received = { a: balanceAt(t.post, iD0) - balanceAt(t.pre, iD0), b: balanceAt(t.post, iD1) - balanceAt(t.pre, iD1) };
  if (paid.a < 0n || paid.b < 0n || paid.a !== received.a || paid.b !== received.b) {
    return no("withdraw_payout_mismatch", `${label}: vault decreases (${paid.a}/${paid.b}) don't equal what the destination accounts received (${received.a}/${received.b})`);
  }
  return { ok: true, kind: "withdraw", signature: t.signature, slot: t.slot, owner, lpBurned: amount, paid, vaultPre, vaultPost };
}

// One transaction that MINTED LP: must be a CPMM initialize or deposit of this pool.
function verifyMint(t, ctx, lp, label) {
  const found = [];
  t.ixs.forEach((ix, i) => {
    if (ix.program !== ctx.programId) return;
    if (hasDisc(ix.data, CPMM_DISC.initialize) && ix.accounts[3] === ctx.poolId && ix.accounts[6] === ctx.lpMint) found.push({ i, kind: "initialize" });
    if (hasDisc(ix.data, CPMM_DISC.deposit) && ix.accounts[2] === ctx.poolId && ix.accounts[12] === ctx.lpMint) found.push({ i, kind: "deposit" });
  });
  if (found.length !== 1) return no("lp_minted_outside_cpmm", `${label}: LP was minted but the transaction holds ${found.length} CPMM initialize/deposit instructions for this pool (needs exactly 1)`);
  if (!t.inner) return no("inner_instructions_missing", `${label}: the node did not record inner instructions, so the LP mint can't be proven`);
  const mint = innerTokenOps(t, found[0].i, [7, 14], ctx.lpMint, 0, 1);
  if (mint.sum !== lp.total || allTokenOps(t, [7, 14], ctx.lpMint, 0).length !== (t.inner.get(found[0].i) || []).filter((x) => TOKEN_PROGRAMS.includes(x.program) && [7, 14].includes(x.data[0]) && x.accounts[0] === ctx.lpMint).length) {
    return no("lp_minted_outside_cpmm", `${label}: LP minted (${lp.total}) is not exactly what the CPMM instruction minted (${mint.sum})`);
  }
  return { ok: true, kind: found[0].kind, signature: t.signature, slot: t.slot, lpMinted: lp.total };
}

// The creation transaction: a finalized, successful CPMM `initialize` for exactly this pool, by the recorded creator.
function verifyCreation(raw, ctx, signature, wallet) {
  if (!raw) return no("creation_tx_not_found", "the pool-creation transaction isn't available at finalized commitment");
  const t = parseTransaction(raw);
  if (t.problem) return no("creation_tx_unreadable", t.problem);
  if (t.failed) return no("creation_tx_failed", "the recorded creation transaction failed");
  if (t.signature !== signature) return no("creation_tx_mismatch", "the fetched transaction is not the recorded creation signature");
  const ix = t.ixs.find((x) => x.program === ctx.programId && hasDisc(x.data, CPMM_DISC.initialize) && x.accounts[3] === ctx.poolId);
  if (!ix) return no("creation_tx_not_initialize", "the recorded creation transaction holds no CPMM initialize for this pool");
  const a = ix.accounts;
  if (a.length < 14 || a[0] !== wallet || !t.signers.has(a[0])) return no("creation_tx_creator_mismatch", "the creation transaction wasn't initialised and signed by the recorded wallet");
  if (a[1] !== ctx.config || a[2] !== ctx.authority || a[4] !== ctx.mintA || a[5] !== ctx.mintB || a[6] !== ctx.lpMint || a[10] !== ctx.vaultA || a[11] !== ctx.vaultB || a[13] !== ctx.observation) {
    return no("creation_tx_pool_mismatch", "the creation transaction's accounts aren't this pool's config, authority, mints, LP mint, vaults and observation account");
  }
  const lp = deltas(t, ctx.lpMint);
  const minted = verifyMint(t, ctx, lp, "creation transaction");
  if (!minted.ok) return minted;
  if (minted.kind !== "initialize") return no("creation_tx_not_initialize", "the creation transaction minted LP through something other than initialize");
  return { ok: true, signature: t.signature, slot: t.slot, creator: a[0], lpMinted: minted.lpMinted };
}

// inputs: { record, pending, pool (evaluatePool result at FINALIZED), lpBalance (the recorded wallet's LP, raw string), history, now }
//   history = { complete, why?, programId, txs: [{ signature, tx }] (raw finalized getTransaction results of every non-failed signature
//               that touched the LP mint), failedCount, creationTx (raw, fetched separately by signature) }
// Returns { ok:true, evidence, signatures:{ pool, removal }, note } or { ok:false, why, detail }.
export function judgeDrainedPool({ record, pending, pool, lpBalance, history, now = Date.now() }) {
  try {
    const wallet = record?.wallet;
    const creationSignature = pending?.signature;
    if (!wallet || !creationSignature) return no("record_incomplete", "the lock record lacks the wallet or the pool-creation signature");

    // ---- 1 + 2: the pool itself ----
    if (!pool?.ok) return no("pool_unverified", pool?.reason || "unreadable");
    if (pool.poolId !== pending.poolId || (record.poolId && record.poolId !== pool.poolId)) return no("pool_mismatch", "the verified pool isn't the recorded pool");
    if (pool.mint !== record.mint) return no("token_mismatch", "the pool's token isn't the recorded token");
    if (pool.creator !== wallet || (pending.wallet && pending.wallet !== wallet)) return no("creator_mismatch", "the pool's creator isn't the recorded wallet");
    if (record.lpMint && record.lpMint !== pool.lpMint) return no("lp_mint_mismatch", "the pool's LP mint isn't the recorded LP mint");
    if (pool.mintSupply !== 0n) return no("lp_supply_not_zero", `LP mint supply is ${pool.mintSupply}`);
    if (pool.stateLpSupply - pool.mintSupply !== LOCKED_LP || pool.stateLpSupply !== LOCKED_LP) return no("lp_supply_inconsistent", `pool lp_supply ${pool.stateLpSupply} vs LP mint supply ${pool.mintSupply}`);
    let balance;
    try {
      balance = BigInt(lpBalance);
    } catch {
      return no("wallet_balance_unreadable", "the wallet's LP balance couldn't be read");
    }
    if (balance !== 0n) return no("wallet_holds_lp", `the recorded wallet still holds ${balance} LP`);
    if (!pool.accruedFees) return no("fees_unreadable", "the pool's accrued-fee fields couldn't be read, so residual vault balances can't be explained");

    // ---- history ----
    if (!history || history.complete !== true) return no(history?.why || "history_incomplete", history?.detail || "the LP mint's finalized history could not be read completely");
    if (typeof history.programId !== "string" || !Array.isArray(history.txs)) return no("history_incomplete", "malformed history");
    const solIsA = pool.mintA === WSOL;
    if (pool.mintA === pool.mintB || (!solIsA && pool.mintB !== WSOL)) return no("pool_mismatch", "the pool isn't a Token/SOL pair");
    const ctx = { programId: history.programId, poolId: pool.poolId, lpMint: pool.lpMint, authority: pool.authority, config: pool.config, vaultA: pool.vaultA, vaultB: pool.vaultB, mintA: pool.mintA, mintB: pool.mintB, observation: pool.observation };
    if (!ctx.authority || !ctx.observation) return no("pool_unverified", "the pool evidence lacks its derived authority");

    // ---- 3: the creation transaction, verified on its own ----
    const creation = verifyCreation(history.creationTx, ctx, creationSignature, wallet);
    if (!creation.ok) return creation;

    // ---- 4: every LP-changing transaction ----
    const seen = new Set();
    const withdrawals = [];
    const mints = [];
    let net = 0n;
    for (const entry of history.txs) {
      const t = parseTransaction(entry?.tx);
      if (t.problem) return no("history_unreadable", `${entry?.signature || "?"}: ${t.problem}`);
      if (t.failed) return no("history_inconsistent", `${t.signature}: a failed transaction was listed as successful`);
      if (!t.signature || t.signature !== entry.signature || seen.has(t.signature) || !Number.isSafeInteger(t.slot)) return no("history_inconsistent", "a history entry doesn't match its transaction, or is repeated");
      seen.add(t.signature);
      const lp = deltas(t, ctx.lpMint);
      if (lp.total === 0n) {
        // No net LP change (at most a transfer between accounts). It must not hide a burn or a mint.
        if (allTokenOps(t, [8, 15], ctx.lpMint, 1).length || allTokenOps(t, [7, 14], ctx.lpMint, 0).length) return no("history_inconsistent", `${t.signature}: LP burn/mint instructions with no net LP change`);
        continue;
      }
      if (t.signature === creationSignature) {
        // The creation transaction is identity evidence only; it must be the single initialize and never a burn.
        if (lp.total <= 0n) return no("creation_tx_mismatch", "the creation transaction reduced LP supply");
        mints.push({ signature: t.signature, slot: t.slot, kind: "initialize", lpMinted: lp.total });
        net += lp.total;
        continue;
      }
      if (lp.total < 0n) {
        const w = verifyWithdraw(t, ctx, lp, t.signature);
        if (!w.ok) return w;
        withdrawals.push(w);
      } else {
        const m = verifyMint(t, ctx, lp, t.signature);
        if (!m.ok) return m;
        mints.push(m);
      }
      net += lp.total;
    }
    if (!seen.has(creationSignature)) return no("history_incomplete", "the creation transaction does not appear in the LP mint's history");
    if (net !== pool.mintSupply) return no("history_incomplete", `LP changes in the fetched history add up to ${net}, but the LP mint supply is ${pool.mintSupply}: part of the history is missing`);
    if (!withdrawals.length) return no("no_withdrawal_found", "no finalized CPMM withdraw transaction was found");

    // ---- the FINAL LP-changing transaction must be one withdraw (unique slot) ----
    const changing = [...withdrawals, ...mints];
    const last = Math.max(...changing.map((c) => c.slot));
    const atLast = changing.filter((c) => c.slot === last);
    if (atLast.length !== 1 || atLast[0].kind !== "withdraw") return no("final_withdrawal_ambiguous", "the last LP-changing transaction isn't a single withdraw");
    const final = atLast[0];
    if (final.signature === creationSignature) return no("creation_tx_mismatch", "the creation signature is not withdrawal evidence");
    if (final.slot < creation.slot) return no("history_inconsistent", "the final withdrawal precedes pool creation");
    // Nothing is left after the final withdraw: its burn is the whole remaining supply, so S = L + 100.
    const supplyBefore = final.lpBurned;
    const S = supplyBefore + LOCKED_LP;

    // ---- 5: vault balances: only documented residual dust (plus accrued fees) may remain ----
    const now_ = { a: solIsA ? pool.solReserve : pool.tokenReserve, b: solIsA ? pool.tokenReserve : pool.solReserve };
    const fees = pool.accruedFees;
    const vaults = {};
    for (const side of ["a", "b"]) {
      const pre = final.vaultPre[side];
      const paid = final.paid[side];
      const maxPaid = (supplyBefore * pre) / S;
      const maxResidual = ceilDiv(LOCKED_LP * pre, S);
      const residual = now_[side] - fees[side];
      if (paid > maxPaid) return no("withdraw_overpaid", `the final withdrawal paid ${paid} but a share of ${supplyBefore}/${S} allows at most ${maxPaid}`);
      if (residual < 0n) return no("vault_inconsistent", `the ${side === "a" ? "first" : "second"} vault holds less than its accrued fees`);
      if (residual > maxResidual) return no("vault_residual_too_large", `the ${side === "a" ? "first" : "second"} vault still holds ${residual} beyond accrued fees; documented dust is at most ${maxResidual}`);
      vaults[side] = { balance: String(now_[side]), accruedFees: String(fees[side]), residual: String(residual), maxResidual: String(maxResidual), preFinalWithdrawal: String(pre), paidByFinalWithdrawal: String(paid) };
    }
    const named = (side) => (pool[side === "a" ? "mintA" : "mintB"] === WSOL ? "sol" : "token");
    const evidence = {
      method: VERIFICATION_VERSION,
      commitment: "finalized",
      verifiedAt: now,
      pool: { poolId: pool.poolId, mint: pool.mint, lpMint: pool.lpMint, creator: pool.creator, config: pool.config, authority: pool.authority, vaultA: pool.vaultA, vaultB: pool.vaultB, mintA: pool.mintA, mintB: pool.mintB },
      creation: { signature: creation.signature, slot: creation.slot, creator: creation.creator, lpMinted: String(creation.lpMinted), usedAsWithdrawalEvidence: false },
      withdrawals: withdrawals
        .sort((x, y) => x.slot - y.slot)
        .map((w) => ({ signature: w.signature, slot: w.slot, owner: w.owner, lpBurned: String(w.lpBurned), burnVerified: true, paid: { [named("a")]: String(w.paid.a), [named("b")]: String(w.paid.b) }, final: w.signature === final.signature })),
      otherLpMints: mints.filter((m) => m.signature !== creationSignature).map((m) => ({ signature: m.signature, slot: m.slot, kind: m.kind, lpMinted: String(m.lpMinted) })),
      lp: { mintSupply: String(pool.mintSupply), poolLpSupply: String(pool.stateLpSupply), lockedLp: String(LOCKED_LP), walletBalance: String(balance), historyNet: String(net) },
      vaults: { [named("a")]: vaults.a, [named("b")]: vaults.b },
      history: { transactions: history.txs.length, failedSkipped: Number(history.failedCount) || 0, complete: true },
    };
    return { ok: true, evidence, signatures: { pool: creation.signature, removal: final.signature }, note: RESOLUTION_NOTE };
  } catch (err) {
    return no("verification_error", String(err?.message || err));
  }
}
