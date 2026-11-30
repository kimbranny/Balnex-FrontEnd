// Makes a legacy `Transaction` returned by the Raydium SDK ready for inspection and signing.
//
// With txVersion LEGACY the SDK hands back a bare web3.js Transaction: its instructions are built
// but recentBlockhash and feePayer are NOT set (the SDK only fills them in inside its own execute()).
// web3.js's compileMessage() then throws "Transaction recentBlockhash required" (or "... feePayer
// required"). A VersionedTransaction already carries both inside its message, so it is left alone.
//
// One getLatestBlockhash call, only when the blockhash is actually missing. No retry loop.
export const isVersionedTx = (tx) => !!tx && typeof tx.version !== "undefined" && !!tx.message;

// `force` replaces an existing blockhash with a fresh one. Used immediately before the wallet is asked
// to sign, so the transaction's ~60-90s life is spent while the person approves, not while it waited.
// Only legacy transactions are touched (nothing is signed yet, so nothing is invalidated).
export async function finalizeLegacyTransaction(connection, tx, feePayer, { force = false } = {}) {
  if (!tx || isVersionedTx(tx)) return tx;
  if (!tx.feePayer && feePayer) tx.feePayer = feePayer;
  if (force || !tx.recentBlockhash) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    if (!blockhash) throw new Error("The RPC returned no recent blockhash.");
    tx.recentBlockhash = blockhash;
    tx.lastValidBlockHeight = lastValidBlockHeight;
  }
  return tx;
}
