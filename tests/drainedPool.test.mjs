// MOCKED (synthetic raw JSON transactions and fake chains; nothing touches a network, Redis or a wallet). Resolving a DRAINED pool's
// lifecycle lock: a zero LP supply alone is NOT proof of a withdrawal (LP can be burned without withdrawing the assets), so the lock is
// only resolved with finalized, independently verified CPMM withdraw evidence. Everything else stays in RECOVERY_REQUIRED.
import { makeRunner } from "./load.mjs";
import { WSOL, encodeBase58, decodePoolState } from "../src/lib/poolEvidence.js";
import { judgeDrainedPool, decodeBase58, parseTransaction, CPMM_DISC, TOKEN_PROGRAM, RESOLUTION_NOTE } from "../src/lib/drainedPool.js";
import { transition, isLocked } from "../src/lib/lifecycleMachine.js";
import { createChain, HISTORY_SIGNATURE_LIMIT, HISTORY_FETCH_LIMIT } from "../server/lifecycleLock.js";
const t = makeRunner();

const b58 = (bytes) => encodeBase58(Uint8Array.from(bytes));
const u64le = (v) => { const out = []; let n = BigInt(v); for (let i = 0; i < 8; i += 1) { out.push(Number(n & 255n)); n >>= 8n; } return out; };
t.ok("base58 decode round-trips (leading zeros too)", b58(decodeBase58(b58([0, 0, 5, 200, 7]))) === b58([0, 0, 5, 200, 7]) && decodeBase58("0OIl") === null);

const PROGRAM = "CPMMprogram", AUTH = "PoolAuthority", POOL = "ThePool", LP = "TheLpMint", MINT = "TheToken", CONFIG = "TheConfig", OBS = "TheObservation";
const VA = "VaultSol", VB = "VaultToken", WALLET = "Wallet", OTHER = "OtherWallet", OWNER_LP = "WalletLpAccount", U_SOL = "WalletWsol", U_TOK = "WalletToken";
const SIG_C = "SIG_CREATE", SIG_W = "SIG_WITHDRAW", SIG_W1 = "SIG_WITHDRAW_1", SIG_W2 = "SIG_WITHDRAW_2", SIG_BURN = "SIG_BURN";
const L0 = 2_000_000_000n - 100n; // LP minted by initialize: sqrt(1e9 * 4e9) = 2e9, minus the locked 100

// ---- raw `getTransaction` (encoding "json") builder ----
function tx({ sig, slot, signer = WALLET, ixs, inner = {}, pre = [], post = [], err = null, noInner = false }) {
  const keys = [signer];
  const at = (k) => { if (!keys.includes(k)) keys.push(k); return keys.indexOf(k); };
  const comp = (i) => ({ programIdIndex: at(i.p), accounts: i.a.map(at), data: i.d });
  const instructions = ixs.map(comp);
  const innerInstructions = Object.entries(inner).map(([index, list]) => ({ index: Number(index), instructions: list.map(comp) }));
  const bal = (list) => list.map((x) => ({ accountIndex: at(x.k), mint: x.mint, owner: "x", uiTokenAmount: { amount: String(x.v) } }));
  const preTokenBalances = bal(pre), postTokenBalances = bal(post);
  return { slot, transaction: { signatures: [sig], message: { header: { numRequiredSignatures: 1 }, accountKeys: keys, instructions } }, meta: { err, innerInstructions: noInner ? null : innerInstructions, preTokenBalances, postTokenBalances } };
}
const ixData = (disc, ...nums) => b58([...disc, ...nums.flatMap(u64le)]);
const burnIx = (amount, from = OWNER_LP) => ({ p: TOKEN_PROGRAM, a: [from, LP, WALLET], d: b58([8, ...u64le(amount)]) });
const mintIx = (amount) => ({ p: TOKEN_PROGRAM, a: [LP, OWNER_LP, AUTH], d: b58([7, ...u64le(amount)]) });
const initAccounts = (creator = WALLET) => [creator, CONFIG, AUTH, POOL, WSOL, MINT, LP, "cSol", "cTok", OWNER_LP, VA, VB, "poolFee", OBS];

const creationTx = (o = {}) => tx({
  sig: SIG_C, slot: 10, signer: o.creator || WALLET,
  ixs: [{ p: PROGRAM, a: o.accounts || initAccounts(o.creator || WALLET), d: ixData(CPMM_DISC.initialize, 1, 1, 0) }],
  inner: { 0: [mintIx(L0)] }, pre: [], post: [{ k: OWNER_LP, mint: LP, v: L0 }, { k: VA, mint: WSOL, v: 1_000_000_000n }, { k: VB, mint: MINT, v: 4_000_000_000n }], ...o.extra,
});
// One withdraw of `amount` LP. vault pre/post are given; the destination accounts receive exactly what the vaults lose unless overridden.
function withdrawTx({ sig = SIG_W, slot = 20, amount = L0, lpPre = amount, va = [1_000_000_000n, 50n], vb = [4_000_000_000n, 200n], received, accounts, withBurn = true, noInner = false, extraIxs = [], extraInner = [], lpPost = 0n, signer } = {}) {
  const acc = accounts || [WALLET, AUTH, POOL, OWNER_LP, U_SOL, U_TOK, VA, VB, "tokProg", "tok22", WSOL, MINT, LP, "memo"];
  const got = received || [va[0] - va[1], vb[0] - vb[1]];
  return tx({
    sig, slot, noInner, ...(signer ? { signer } : {}),
    ixs: [{ p: PROGRAM, a: acc, d: ixData(CPMM_DISC.withdraw, amount, 0, 0) }, ...extraIxs],
    inner: { 0: [...(withBurn ? [burnIx(amount)] : []), ...extraInner] },
    pre: [{ k: OWNER_LP, mint: LP, v: lpPre }, { k: VA, mint: WSOL, v: va[0] }, { k: VB, mint: MINT, v: vb[0] }],
    post: [{ k: OWNER_LP, mint: LP, v: lpPost }, { k: VA, mint: WSOL, v: va[1] }, { k: VB, mint: MINT, v: vb[1] }, { k: U_SOL, mint: WSOL, v: got[0] }, { k: U_TOK, mint: MINT, v: got[1] }],
  });
}
// LP burned directly with the SPL token program: the supply drops to zero but the vaults keep everything.
const directBurnTx = (o = {}) => tx({ sig: SIG_BURN, slot: 20, ixs: [burnIx(L0)], pre: [{ k: OWNER_LP, mint: LP, v: L0 }], post: [{ k: OWNER_LP, mint: LP, v: 0n }], ...o });

const facts = (o = {}) => ({ ok: true, poolId: POOL, mint: MINT, lpMint: LP, creator: WALLET, config: CONFIG, authority: AUTH, observation: OBS, accruedFees: { a: 0n, b: 0n }, vaultA: VA, vaultB: VB, mintA: WSOL, mintB: MINT, solReserve: 50n, tokenReserve: 200n, mintSupply: 0n, stateLpSupply: 100n, lockedLp: 100n, hasLiquidity: false, drained: true, ...o });
const hist = (txs, o = {}) => ({ complete: true, programId: PROGRAM, txs: txs.map((x) => ({ signature: x.transaction.signatures[0], tx: x })), failedCount: 0, creationTx: creationTx(), ...o });
const record = (o = {}) => ({ state: "POOL_PENDING", version: 3, wallet: WALLET, mint: MINT, poolId: POOL, signatures: { token: "SIG_TOKEN" }, history: [], pending: { kind: "pool", signature: SIG_C, poolId: POOL, wallet: WALLET, lastValidBlockHeight: 10, at: 1 }, ...o });
const judge = (o = {}) => { const r = o.record || record(); return judgeDrainedPool({ record: r, pending: r.pending, pool: facts(), lpBalance: "0", history: hist([creationTx(), withdrawTx()]), now: 5, ...o }); };
const refused = (label, o, why) => { const r = judge(o); t.ok(label, r.ok === false && r.why === why, JSON.stringify({ ok: r.ok, why: r.why, detail: r.detail })); };

// ================= the verified-withdrawal happy path =================
{ const r = judge();
  t.ok("verified: creation + a real CPMM withdraw with an inner LP burn + dust-only vaults -> ok", r.ok === true, JSON.stringify(r));
  const e = r.evidence || {};
  t.ok("the removal signature is the WITHDRAWAL, the pool signature is the CREATION (never swapped)", r.signatures?.removal === SIG_W && r.signatures?.pool === SIG_C && r.signatures.removal !== r.signatures.pool);
  t.ok("the creation is recorded as identity evidence only", e.creation?.signature === SIG_C && e.creation.usedAsWithdrawalEvidence === false && e.creation.lpMinted === String(L0) && e.creation.creator === WALLET);
  t.ok("the withdrawal is recorded with its burn, owner, slot and payout", e.withdrawals?.length === 1 && e.withdrawals[0].signature === SIG_W && e.withdrawals[0].burnVerified === true && e.withdrawals[0].final === true && e.withdrawals[0].lpBurned === String(L0) && e.withdrawals[0].owner === WALLET && e.withdrawals[0].paid.sol === "999999950" && e.withdrawals[0].paid.token === "3999999800");
  t.ok("LP evidence: supply 0, pool lp_supply 100, lock 100, wallet 0, history net 0", e.lp?.mintSupply === "0" && e.lp.poolLpSupply === "100" && e.lp.lockedLp === "100" && e.lp.walletBalance === "0" && e.lp.historyNet === "0");
  t.ok("vault evidence: balances, fees, residual and the documented dust bound for BOTH vaults", e.vaults?.sol?.balance === "50" && e.vaults.sol.residual === "50" && e.vaults.sol.maxResidual === "50" && e.vaults.token?.balance === "200" && e.vaults.token.residual === "200" && e.vaults.token.maxResidual === "200");
  t.ok("evidence names the method and finalized commitment, and is JSON-safe (no BigInt)", e.method === "drained-pool-v1" && e.commitment === "finalized" && JSON.stringify(e).length > 200);
  t.ok("the note says exactly what was verified", r.note === RESOLUTION_NOTE && /independently verified; no active liquidity remains/.test(r.note)); }
{ // a partial withdrawal first, then the final one: dust is judged against the FINAL withdrawal's own pre-balances
  const w1 = withdrawTx({ sig: SIG_W1, slot: 20, amount: 1_000_000_000n - 100n, va: [1_000_000_000n, 500_000_050n], vb: [4_000_000_000n, 2_000_000_200n] });
  const w2 = withdrawTx({ sig: SIG_W2, slot: 30, amount: 1_000_000_000n, va: [500_000_050n, 50n], vb: [2_000_000_200n, 200n] });
  const r = judge({ history: hist([creationTx(), w1, w2]) });
  t.ok("two withdrawals (partial then final): ok, the final one is the later slot", r.ok === true && r.signatures.removal === SIG_W2 && r.evidence.withdrawals.length === 2 && r.evidence.withdrawals[1].final === true && r.evidence.withdrawals[0].final === false, JSON.stringify(r)); }
{ const move = tx({ sig: "SIG_MOVE", slot: 15, ixs: [], pre: [{ k: OWNER_LP, mint: LP, v: L0 }, { k: "NewLpAccount", mint: LP, v: 0n }], post: [{ k: OWNER_LP, mint: LP, v: L0 - 5n }, { k: "NewLpAccount", mint: LP, v: 5n }] });
  const w = withdrawTx();
  const r = judge({ history: hist([creationTx(), move, w]) });
  t.ok("a plain LP transfer between accounts (net zero, no burn) is fine", r.ok === true, JSON.stringify(r)); }
{ const parsed = parseTransaction(withdrawTx());
  t.ok("parser: signature, slot, signer and inner burn are read from raw JSON", parsed.signature === SIG_W && parsed.slot === 20 && parsed.signers.has(WALLET) && parsed.inner.get(0).length === 1); }

// ================= LP burned WITHOUT a withdrawal =================
{ const r = judge({ pool: facts({ solReserve: 1_000_000_000n, tokenReserve: 4_000_000_000n }), history: hist([creationTx(), directBurnTx()]) });
  t.ok("supply is zero and the wallet holds nothing, but LP was only BURNED: refused as lp_burned_outside_withdraw", r.ok === false && r.why === "lp_burned_outside_withdraw", JSON.stringify(r));
  t.ok("...and the full vault balances alone would also have been refused", judge({ pool: facts({ solReserve: 1_000_000_000n, tokenReserve: 4_000_000_000n }) }).why === "vault_residual_too_large"); }
refused("a withdraw for half and a direct burn of the rest: the burn doesn't match the withdraw", { history: hist([creationTx(), withdrawTx({ amount: L0 / 2n, lpPre: L0, lpPost: 0n })]) }, "lp_burned_outside_withdraw");
refused("a withdraw WITHOUT an inner LP burn is refused", { history: hist([creationTx(), withdrawTx({ withBurn: false })]) }, "lp_burned_outside_withdraw");
refused("an extra direct burn hidden in the same transaction is refused", { history: hist([creationTx(), withdrawTx({ extraIxs: [burnIx(0n)] })]) }, "lp_burned_outside_withdraw");
refused("a withdraw instruction for ANOTHER pool doesn't count", { history: hist([creationTx(), withdrawTx({ accounts: [WALLET, AUTH, "AnotherPool", OWNER_LP, U_SOL, U_TOK, VA, VB, "tokProg", "tok22", WSOL, MINT, LP, "memo"] })]) }, "lp_burned_outside_withdraw");

// ================= missing / insufficient withdrawal evidence =================
refused("only the creation transaction in the history (no withdrawal signature at all): the LP history doesn't add up", { history: hist([creationTx()]) }, "history_incomplete");
refused("the creation signature offered as the only evidence is not a withdrawal", { history: hist([creationTx()], { creationTx: creationTx() }), pending: { ...record().pending } }, "history_incomplete");
refused("the withdrawal is in the history but the creation transaction is not: incomplete", { history: hist([withdrawTx()]) }, "history_incomplete");
refused("no creation signature recorded", { record: record({ pending: { kind: "pool", poolId: POOL, wallet: WALLET } }) }, "record_incomplete");
refused("a withdrawal whose vault decrease isn't what the destination accounts received", { history: hist([creationTx(), withdrawTx({ received: [1n, 1n] })]) }, "withdraw_payout_mismatch");
refused("a withdrawal that paid out more than the LP's share", { history: hist([creationTx(), withdrawTx({ vb: [4_000_000_000n, 0n] })]), pool: facts({ tokenReserve: 0n }) }, "withdraw_overpaid");
refused("a withdraw naming a different authority/vault is refused", { history: hist([creationTx(), withdrawTx({ accounts: [WALLET, "FakeAuthority", POOL, OWNER_LP, U_SOL, U_TOK, VA, VB, "tokProg", "tok22", WSOL, MINT, LP, "memo"] })]) }, "withdraw_accounts_mismatch");
refused("a withdraw not signed by its owner is refused", { history: hist([creationTx(), withdrawTx({ signer: OTHER })]) }, "withdraw_not_signed_by_owner");
{ const a = withdrawTx({ sig: SIG_W1, amount: L0 / 2n, lpPre: L0 / 2n, va: [1_000_000_000n, 500_000_050n], vb: [4_000_000_000n, 2_000_000_200n] });
  const b = withdrawTx({ sig: SIG_W2, amount: L0 / 2n, lpPre: L0 / 2n, va: [500_000_050n, 50n], vb: [2_000_000_200n, 200n] });
  refused("two withdrawals in the same slot: the final one is ambiguous", { history: hist([creationTx(), a, b]) }, "final_withdrawal_ambiguous"); }
{ const dep = tx({ sig: "SIG_DEP", slot: 40, ixs: [{ p: PROGRAM, a: [WALLET, AUTH, POOL, OWNER_LP, U_SOL, U_TOK, VA, VB, "tp", "t22", WSOL, MINT, LP], d: ixData(CPMM_DISC.deposit, 5, 9, 9) }], inner: { 0: [mintIx(5n)] }, pre: [{ k: OWNER_LP, mint: LP, v: 0n }], post: [{ k: OWNER_LP, mint: LP, v: 5n }] });
  refused("a deposit after the withdrawal that is then not fully withdrawn can't pass (history net != supply)", { history: hist([creationTx(), withdrawTx(), dep]) }, "history_incomplete"); }

// ================= mismatched creator / mint / pool =================
refused("pool creator is not the recorded wallet", { pool: facts({ creator: OTHER }) }, "creator_mismatch");
refused("recorded wallet differs from the pending wallet", { record: record({ pending: { ...record().pending, wallet: OTHER } }) }, "creator_mismatch");
refused("pool belongs to a different token", { pool: facts({ mint: "SomeOtherToken" }) }, "token_mismatch");
refused("pool isn't the recorded pool", { pool: facts({ poolId: "SomeOtherPool" }) }, "pool_mismatch");
refused("pool's LP mint isn't the recorded LP mint", { record: record({ lpMint: "OtherLp" }) }, "lp_mint_mismatch");
refused("the creation transaction was made by a different wallet", { history: hist([creationTx({ creator: OTHER }), withdrawTx()], { creationTx: creationTx({ creator: OTHER }) }) }, "creation_tx_creator_mismatch");
refused("the creation transaction initialised a different pool's accounts", { history: hist([creationTx(), withdrawTx()], { creationTx: creationTx({ accounts: initAccounts().map((a) => (a === VB ? "OtherVault" : a)) }) }) }, "creation_tx_pool_mismatch");
refused("the creation transaction is not available", { history: hist([creationTx(), withdrawTx()], { creationTx: null }) }, "creation_tx_not_found");
refused("the creation transaction failed", { history: hist([creationTx(), withdrawTx()], { creationTx: creationTx({ extra: { err: { InstructionError: [0, "Custom"] } } }) }) }, "creation_tx_failed");
{ const other = creationTx(); other.transaction.signatures = ["SIG_SOMETHING_ELSE"];
  refused("the fetched creation transaction isn't the recorded signature", { history: hist([creationTx(), withdrawTx()], { creationTx: other }) }, "creation_tx_mismatch"); }
{ const w = withdrawTx(); const noInit = creationTx({ accounts: initAccounts() }); noInit.transaction.message.instructions[0].data = ixData(CPMM_DISC.withdraw, 1, 1, 0);
  refused("the 'creation' transaction isn't an initialize", { history: hist([creationTx(), w], { creationTx: noInit }) }, "creation_tx_not_initialize"); }

// ================= LP supply / wallet / pool consistency =================
refused("LP mint supply is not zero", { pool: facts({ mintSupply: 1n, stateLpSupply: 101n, hasLiquidity: true, drained: false }) }, "lp_supply_not_zero");
refused("pool lp_supply - LP supply isn't exactly 100", { pool: facts({ stateLpSupply: 99n }) }, "lp_supply_inconsistent");
refused("the recorded wallet still holds LP", { lpBalance: "7" }, "wallet_holds_lp");
refused("the wallet's LP balance is unreadable", { lpBalance: "not-a-number" }, "wallet_balance_unreadable");
refused("pool evidence not ok", { pool: { ok: false, reason: "unreadable" } }, "pool_unverified");

// ================= vault balances: only documented dust =================
refused("token vault holds more than documented dust", { pool: facts({ tokenReserve: 201n }) }, "vault_residual_too_large");
refused("SOL vault holds more than documented dust", { pool: facts({ solReserve: 51n }) }, "vault_residual_too_large");
refused("a large balance left in the vault (burn-only scenario shape)", { pool: facts({ solReserve: 1_000_000_000n }) }, "vault_residual_too_large");
t.ok("extra balance that IS accrued fees is explained (fees are not LP-owned)", judge({ pool: facts({ tokenReserve: 301n, accruedFees: { a: 0n, b: 101n } }) }).ok === true);
refused("fees larger than the vault is inconsistent", { pool: facts({ tokenReserve: 10n, accruedFees: { a: 0n, b: 11n } }) }, "vault_inconsistent");
refused("accrued-fee fields unreadable: residuals can't be explained", { pool: facts({ accruedFees: null }) }, "fees_unreadable");
t.ok("less than the dust bound is also fine (rounding)", judge({ pool: facts({ solReserve: 49n, tokenReserve: 150n }) }).ok === true);

// ================= incomplete / unreadable history =================
refused("history marked incomplete by the reader (too long) keeps its reason", { history: { complete: false, why: "history_too_long", detail: "x", programId: PROGRAM, txs: [] } }, "history_too_long");
refused("no history at all", { history: null }, "history_incomplete");
{ const h = hist([creationTx(), withdrawTx()]); h.txs[1].tx = { slot: 20, transaction: { signatures: [SIG_W], message: {} } };
  refused("a transaction with no metadata is unreadable", { history: h }, "history_unreadable"); }
refused("inner instructions not recorded by the node: the burn can't be proven", { history: hist([creationTx(), withdrawTx({ noInner: true })]) }, "inner_instructions_missing");
{ const h = hist([creationTx(), withdrawTx()]); h.txs.push({ signature: SIG_W, tx: withdrawTx() });
  refused("a repeated transaction in the history is inconsistent", { history: h }, "history_inconsistent"); }
{ const h = hist([creationTx(), withdrawTx()]); h.txs[1].signature = "SIG_LABEL_DIFFERS";
  refused("a history entry whose label differs from its transaction signature", { history: h }, "history_inconsistent"); }
{ const failed = withdrawTx(); failed.meta.err = { InstructionError: [0, "x"] };
  refused("a failed transaction listed as successful", { history: hist([creationTx(), failed]) }, "history_inconsistent"); }

// ================= machine level: transition() with a fake chain =================
const mkChain = (o = {}) => {
  const calls = [];
  const chain = {
    calls,
    pool: async (id, commitment = "confirmed") => { calls.push(["pool", commitment]); if (o.poolThrows && commitment === "finalized") throw Object.assign(new Error("rpc 503"), { rpc: true }); return (commitment === "finalized" ? o.finalized : o.confirmed) || facts(); },
    lpBalanceRaw: async (w, m, c) => { calls.push(["lp", c]); if (o.lpThrows) throw Object.assign(new Error("rpc 500"), { rpc: true }); return o.lp ?? "0"; },
    txCheck: async () => ({ state: "notfound" }), blockHeight: async () => 1, mintExists: async () => true,
  };
  if (!o.noHistory) chain.poolHistory = async (f, a) => { calls.push(["history", f.lpMint, a.creationSignature]); if (o.historyThrows) throw Object.assign(new Error("rpc network error"), { rpc: true }); return o.history || hist([creationTx(), withdrawTx()]); };
  return chain;
};
const rec = (state = "POOL_PENDING", extra = {}) => record({ state, ...(state === "RECOVERY_REQUIRED" ? { recoveringFrom: "POOL_PENDING" } : {}), ...extra });
const reconcile = (r, chain) => transition(r, { action: "reconcile" }, chain, 1_000);

{ const chain = mkChain(); const out = await reconcile(rec(), chain);
  const r = out.record;
  t.ok("verified drained pool from POOL_PENDING -> RESOLVED (lock released), NEVER POOL_RUNNING", out.result.ok === true && r.state === "RESOLVED" && !isLocked(r), JSON.stringify(out.result));
  t.ok("the record carries the creation AND removal signatures, the full verification and a truthful note", r.signatures.pool === SIG_C && r.signatures.removal === SIG_W && r.signatures.token === "SIG_TOKEN" && r.evidence.verification.method === "drained-pool-v1" && r.evidence.verification.withdrawals[0].signature === SIG_W && r.evidence.lpMintSupply === "0" && r.history.at(-1).note === RESOLUTION_NOTE && r.pending === null && r.recoveringFrom === null && r.resolution === "drained_pool_verified");
  t.ok("it was never in POOL_RUNNING along the way", !r.history.some((h) => h.to === "POOL_RUNNING"));
  t.ok("the check re-read the pool, the wallet LP balance and the history at FINALIZED, with the creation signature", chain.calls.some((c) => c[0] === "pool" && c[1] === "finalized") && chain.calls.some((c) => c[0] === "lp" && c[1] === "finalized") && chain.calls.some((c) => c[0] === "history" && c[2] === SIG_C));
  t.ok("the stored record is JSON-safe", JSON.stringify(r).includes("verification")); }
{ const out = await reconcile(rec("RECOVERY_REQUIRED"), mkChain());
  t.ok("the same proof resolves a record that is already in RECOVERY_REQUIRED (recoveringFrom POOL_PENDING)", out.result.ok === true && out.record.state === "RESOLVED" && out.record.history.at(-1).from === "RECOVERY_REQUIRED"); }

const stays = async (label, o, why, state = "POOL_PENDING") => {
  const before = rec(state); const out = await reconcile(before, mkChain(o));
  t.ok(label, out.result.ok === false && out.result.reason === "pool_has_no_liquidity" && out.result.why === why && out.record.state === "RECOVERY_REQUIRED" && isLocked(out.record) && out.record.pending?.signature === SIG_C && out.record.state !== "POOL_RUNNING" && out.record.state !== "RESOLVED", JSON.stringify(out.result));
  return out;
};
{ const out = await stays("LP burned without a withdrawal -> RECOVERY_REQUIRED, still locked", { confirmed: facts({ solReserve: 1_000_000_000n, tokenReserve: 4_000_000_000n }), finalized: facts({ solReserve: 1_000_000_000n, tokenReserve: 4_000_000_000n }), history: hist([creationTx(), directBurnTx()]) }, "lp_burned_outside_withdraw");
  t.ok("...the move is recorded with its reason, and POOL_PENDING's evidence is kept", /lp_burned_outside_withdraw/.test(out.record.history.at(-1).note) && out.record.recoveringFrom === "POOL_PENDING"); }
await stays("missing withdrawal (creation only) -> stays locked", { history: hist([creationTx()]) }, "history_incomplete");
await stays("creator mismatch at finalized -> stays locked", { finalized: facts({ creator: OTHER }) }, "creator_mismatch");
await stays("mint mismatch at finalized -> stays locked", { finalized: facts({ mint: "Other" }) }, "token_mismatch");
await stays("vaults beyond dust -> stays locked", { finalized: facts({ tokenReserve: 5_000n }) }, "vault_residual_too_large");
await stays("wallet still holds LP -> stays locked", { lp: "3" }, "wallet_holds_lp");
await stays("history too long -> stays locked", { history: { complete: false, why: "history_too_long", detail: "many", programId: PROGRAM, txs: [] } }, "history_too_long");
await stays("history RPC failure -> stays locked (unreadable is never a pass)", { historyThrows: true }, "evidence_unreadable");
await stays("finalized pool read failure -> stays locked", { poolThrows: true }, "evidence_unreadable");
await stays("wallet LP balance read failure -> stays locked", { lpThrows: true }, "evidence_unreadable");
await stays("confirmed says drained but FINALIZED still shows liquidity -> stays locked", { finalized: facts({ mintSupply: 5n, stateLpSupply: 105n, hasLiquidity: true, drained: false }) }, "not_drained_at_finalized");
await stays("already in RECOVERY_REQUIRED and the evidence is still missing -> unchanged", { history: hist([creationTx()]) }, "history_incomplete", "RECOVERY_REQUIRED");
{ const before = rec("RECOVERY_REQUIRED"); const out = await reconcile(before, mkChain({ historyThrows: true }));
  t.ok("a failed retry from RECOVERY_REQUIRED leaves the stored record untouched", out.record === before && out.changed === false); }
{ const out = await reconcile(rec(), mkChain({ noHistory: true }));
  t.ok("a chain without a history reader keeps the previous behaviour: RECOVERY_REQUIRED, reason pool_has_no_liquidity, no extra fields", out.result.reason === "pool_has_no_liquidity" && out.result.why === undefined && out.record.state === "RECOVERY_REQUIRED"); }

// ---- everything else is unchanged ----
{ const live = facts({ mintSupply: 1000n, stateLpSupply: 1100n, hasLiquidity: true, drained: false, solReserve: 5n, tokenReserve: 9n });
  const out = await reconcile(rec(), mkChain({ confirmed: live, finalized: live }));
  t.ok("a pool WITH liquidity still goes POOL_PENDING -> POOL_RUNNING exactly as before", out.result.ok === true && out.record.state === "POOL_RUNNING" && out.record.signatures.pool === SIG_C && !out.record.evidence.verification); }
{ const out = await reconcile(rec(), mkChain({ confirmed: facts({ mint: "Other" }) }));
  t.ok("a pool for a different token still goes to RECOVERY_REQUIRED(pool_token_mismatch)", out.result.reason === "pool_token_mismatch" && out.record.state === "RECOVERY_REQUIRED"); }
{ const out = await transition(rec("TOKEN_CREATED", { pending: null }), { action: "poolRunning", proof: true, wallet: WALLET, mint: MINT, poolId: POOL }, mkChain(), 1_000);
  t.ok("poolRunning on a drained pool is still refused (pool_has_no_liquidity)", out.result.ok === false && out.result.reason === "pool_has_no_liquidity" && out.record.state === "TOKEN_CREATED"); }
{ const out = await transition(null, { action: "adoptExisting", proof: true, wallet: WALLET, poolId: POOL }, mkChain(), 1_000);
  t.ok("adoptExisting on a drained pool is still refused and writes nothing", out.result.ok === false && out.result.reason === "pool_has_no_liquidity" && out.changed === false); }

// ================= the history reader (createChain().poolHistory) with a fake RPC =================
const sigEntries = (n) => Array.from({ length: n }, (_, i) => ({ signature: `S${i}`, slot: i, err: null }));
function rpcWorld(o = {}) {
  const w = { calls: [], sigs: o.sigs || [{ signature: SIG_W, err: null }, { signature: "SIG_FAILED", err: { InstructionError: [0, "x"] } }, { signature: SIG_C, err: null }], txs: o.txs || { [SIG_W]: withdrawTx(), [SIG_C]: creationTx() }, status: o.status || 200 };
  w.fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); w.calls.push(body);
    if (w.status !== 200) return { ok: false, status: w.status, json: async () => ({}) };
    const result = body.method === "getSignaturesForAddress" ? w.sigs : body.method === "getTransaction" ? (w.txs[body.params[0]] ?? null) : null;
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  w.chain = createChain({ rpcUrl: "https://rpc.example.test", fetchImpl: w.fetchImpl, cpmm: PROGRAM, retries: 0 });
  return w;
}
{ const w = rpcWorld(); const h = await w.chain.poolHistory(facts(), { creationSignature: SIG_C });
  t.ok("history: complete, failed signatures are skipped and counted, the creation transaction is fetched on its own", h.complete === true && h.failedCount === 1 && h.txs.length === 2 && h.creationTx?.transaction.signatures[0] === SIG_C && h.programId === PROGRAM);
  t.ok("every read uses FINALIZED commitment, json encoding and version 0; the failed signature is never fetched", w.calls.every((c) => c.method === "getSignaturesForAddress" ? c.params[1].commitment === "finalized" : c.params[1].commitment === "finalized" && c.params[1].encoding === "json" && c.params[1].maxSupportedTransactionVersion === 0) && !w.calls.some((c) => c.params[0] === "SIG_FAILED") && w.calls[0].params[0] === LP);
  t.ok("the raw result feeds the judge end to end", judgeDrainedPool({ record: record(), pending: record().pending, pool: facts(), lpBalance: "0", history: h, now: 1 }).ok === true);
  t.ok("no write method is ever used (reads only)", w.calls.every((c) => ["getSignaturesForAddress", "getTransaction"].includes(c.method))); }
{ const w = rpcWorld({ sigs: sigEntries(HISTORY_SIGNATURE_LIMIT) }); const h = await w.chain.poolHistory(facts(), { creationSignature: SIG_C });
  t.ok("a full page of signatures might not be the whole history -> incomplete, nothing fetched", h.complete === false && h.why === "history_too_long" && !w.calls.some((c) => c.method === "getTransaction")); }
{ const w = rpcWorld({ sigs: sigEntries(HISTORY_FETCH_LIMIT + 1) }); const h = await w.chain.poolHistory(facts(), { creationSignature: SIG_C });
  t.ok("more successful transactions than the fetch bound -> incomplete (bounded work)", h.complete === false && h.why === "history_too_long"); }
{ const w = rpcWorld({ txs: { [SIG_C]: creationTx() } }); const h = await w.chain.poolHistory(facts(), { creationSignature: SIG_C });
  t.ok("a transaction the node can't return at finalized commitment -> incomplete, never skipped", h.complete === false && h.why === "history_incomplete" && h.txs.length === 0); }
{ const w = rpcWorld({ status: 503 }); let err = null; try { await w.chain.poolHistory(facts(), { creationSignature: SIG_C }); } catch (e) { err = e; }
  t.ok("an RPC failure throws an rpc-tagged error (the machine treats it as unreadable)", err?.rpc === true); }
{ const w = rpcWorld(); const h = await w.chain.poolHistory({ ...facts(), lpMint: null }, { creationSignature: SIG_C });
  t.ok("missing LP mint -> incomplete, no request made", h.complete === false && w.calls.length === 0); }

// ================= fee fields in the pool account =================
{ const d = new Uint8Array(637); const put = (off, v) => d.set(u64le(v), off);
  put(333, 100); put(341, 1); put(349, 2); put(357, 4); put(365, 8); put(397, 16); put(405, 32);
  const s = decodePoolState(d);
  t.ok("accrued fees = protocol + fund + creator for each token (offsets 341/357/397 and 349/365/405)", s.accruedFees.a === 21n && s.accruedFees.b === 42n && s.lpSupplyRaw === 100n);
  t.ok("an account too short to hold the fee fields reports them as unknown, not zero", decodePoolState(new Uint8Array(400)).accruedFees === null); }

process.exit(t.done("drainedPool (MOCKED)") ? 1 : 0);
