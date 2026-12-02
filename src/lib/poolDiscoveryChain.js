// Wires lib/poolDiscovery.js to the real Solana and Raydium SDK objects for the CONFIGURED cluster.
// Uses only SDK helpers that already exist in the installed package (getCpmmPdaPoolId, getCpmmPdaAmmConfigId,
// getPdaPoolAuthority, DEVNET_PROGRAM_ID / CREATE_CPMM_POOL_PROGRAM). No network access happens here.
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { CLUSTER, WSOL_MINT } from "../config";
import { assertExpectedNetwork } from "./network";

export async function buildDiscoveryContext(connection) {
  const sdk = await import("@raydium-io/raydium-sdk-v2");
  const program = CLUSTER === "devnet" ? sdk.DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM : sdk.CREATE_CPMM_POOL_PROGRAM;
  const key = (value) => new PublicKey(value);
  return {
    cluster: CLUSTER,
    programId: program.toBase58(),
    tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    wsol: WSOL_MINT,
    authority: sdk.getPdaPoolAuthority(program).publicKey.toBase58(),
    toKey: (value) => (typeof value === "string" ? key(value) : value),
    toBase58: (bytes) => new PublicKey(bytes).toBase58(),
    derivePoolId: (config, mint0, mint1) => sdk.getCpmmPdaPoolId(program, key(config), key(mint0), key(mint1)).publicKey.toBase58(),
    deriveConfigId: (index) => sdk.getCpmmPdaAmmConfigId(program, index).publicKey.toBase58(),
    // Same ordering the SDK uses when it creates a pool: byte-wise comparison of the two public keys.
    sortMints: (a, b) => (Buffer.compare(key(a).toBuffer(), key(b).toBuffer()) <= 0 ? [a, b] : [b, a]),
    assertNetwork: () => assertExpectedNetwork(connection),
  };
}

export function isAddress(value) {
  try {
    return new PublicKey(String(value).trim()).toBase58() === String(value).trim();
  } catch {
    return false;
  }
}
