// Wallet balances for the two tokens of a pool (plus SOL and the pool's LP token), read straight
// from the chain. Works for classic and Token-2022 mints because it queries by mint, not program.
import { PublicKey } from "@solana/web3.js";

// Sum of every token account the owner holds for one mint (raw units, BigInt).
export async function readTokenBalanceRaw(connection, owner, mint) {
  const accounts = await connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) }, "confirmed");
  return accounts.value.reduce((total, { account }) => total + BigInt(account.data.parsed.info.tokenAmount.amount), 0n);
}

// -> { sol: bigint lamports, tokens: { [mint]: bigint }, lp: bigint, checkedAt }
// Throws on any RPC error: a failed read is never shown as a zero balance.
export async function fetchPoolBalances(connection, owner, { mints, lpMint }) {
  const unique = [...new Set(mints)];
  const [sol, tokenAmounts, lp] = await Promise.all([
    connection.getBalance(owner, "confirmed"),
    Promise.all(unique.map((mint) => readTokenBalanceRaw(connection, owner, mint))),
    lpMint ? readTokenBalanceRaw(connection, owner, lpMint) : Promise.resolve(0n),
  ]);
  return {
    sol: BigInt(sol),
    tokens: Object.fromEntries(unique.map((mint, i) => [mint, tokenAmounts[i]])),
    lp,
    checkedAt: Date.now(),
  };
}
