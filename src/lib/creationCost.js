// What creating a token costs the wallet (all lamports, BigInt). Account rent comes from the connected network itself
// (getMinimumBalanceForRentExemption), never from a hard-coded guess; if it can't be read, callers show "unavailable"
// instead of a made-up number. No SOL leaves the wallet for a first buy or a pool in this step.
export const MINT_ACCOUNT_BYTES = 82;
export const TOKEN_ACCOUNT_BYTES = 165;
export const METADATA_ACCOUNT_BYTES = 679; // Metaplex allocates the maximum size, whatever the name/symbol length
export const LAMPORTS_PER_SIGNATURE = 5000n;
export const CREATION_SIGNATURES = 2n; // the wallet and the new mint account
export const CREATE_BUFFER_LAMPORTS = 2_000_000n; // kept spare for a wallet-added priority fee and rounding

export async function fetchCreationCosts(connection) {
  const [mintRent, tokenAccountRent, metadataRent] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(MINT_ACCOUNT_BYTES),
    connection.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_BYTES),
    connection.getMinimumBalanceForRentExemption(METADATA_ACCOUNT_BYTES),
  ]);
  return sumCreationCosts({ mintRent, tokenAccountRent, metadataRent });
}

export function sumCreationCosts({ mintRent, tokenAccountRent, metadataRent }) {
  const r = { mintRent: BigInt(mintRent), tokenAccountRent: BigInt(tokenAccountRent), metadataRent: BigInt(metadataRent) };
  const networkFee = LAMPORTS_PER_SIGNATURE * CREATION_SIGNATURES;
  return { ...r, networkFee, total: r.mintRent + r.tokenAccountRent + r.metadataRent + networkFee };
}

// -> { ok: true } | { ok: false, kind: "balance_unknown" | "insufficient", needed?, message }
export function checkCreationBalance({ balanceLamports, costs, format }) {
  if (balanceLamports === null || balanceLamports === undefined) return { ok: false, kind: "balance_unknown", message: "Waiting for your SOL balance…" };
  if (!costs) return { ok: true }; // costs unreadable: the wallet and the network simulation remain the guard
  const needed = costs.total + CREATE_BUFFER_LAMPORTS;
  if (BigInt(balanceLamports) < needed) {
    return { ok: false, kind: "insufficient", needed, message: `Not enough SOL to create this token: it needs about ${format(needed)} SOL (rent and network fees, with a small safety margin) and you have ${format(BigInt(balanceLamports))} SOL.` };
  }
  return { ok: true };
}
