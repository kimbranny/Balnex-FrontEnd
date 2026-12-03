// Central network configuration.
// Defaults to Solana Devnet, exactly like the original project.
// Override with a .env file:
//   VITE_SOLANA_CLUSTER=devnet | mainnet
//   VITE_SOLANA_RPC=https://your-rpc-endpoint
import { clusterApiUrl } from "@solana/web3.js";
import { checkConfig } from "./lib/configCheck";

// Only the exact value "mainnet" selects Mainnet. Anything else (missing, mistyped) means Devnet, and a mistyped
// or unusable value is reported in CONFIG_WARNINGS (shown in the network banner). See lib/configCheck.js.
const resolved = checkConfig({ cluster: import.meta.env.VITE_SOLANA_CLUSTER, rpc: import.meta.env.VITE_SOLANA_RPC });

export const CLUSTER = resolved.cluster;

export const ENDPOINT = resolved.rpc || clusterApiUrl(CLUSTER === "mainnet" ? "mainnet-beta" : "devnet");

export const CONFIG_WARNINGS = resolved.warnings;

export const EXPLORER_SUFFIX = CLUSTER === "devnet" ? "?cluster=devnet" : "";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export const LOCAL_TOKENS_KEY = `balnex:tokens:${CLUSTER}`;
export const LAST_POOL_KEY = `balnex:last-pool:${CLUSTER}`;

// ---------------------------------------------------------------------------
// Service fees (authority revocation only). Change these here, or via .env.
//   VITE_AUTHORITY_FEE_SOL   price per authority revoked, in SOL (default 0.1)
//   VITE_TREASURY_WALLET     BALNEX treasury address that receives fees (no default)
//   VITE_ENABLE_MAINNET_FEES "true" to allow collecting fees on Mainnet (default off)
// There is deliberately NO default treasury address: until one is configured, paid
// revocation is disabled rather than sending funds to an invented address.
// ---------------------------------------------------------------------------
export const AUTHORITY_FEE_SOL = import.meta.env.VITE_AUTHORITY_FEE_SOL || "0.1";
export const TREASURY_WALLET = (import.meta.env.VITE_TREASURY_WALLET || "").trim();
export const MAINNET_FEES_ENABLED = import.meta.env.VITE_ENABLE_MAINNET_FEES === "true";

// Token logo + metadata hosting (optional). Without a key, new tokens get on-chain name/symbol only and the
// logo stays inside BALNEX. See .env.example for the trade-offs of putting a key in a browser app.
//   VITE_PINATA_JWT     Pinata API key (JWT). Use a key scoped to pinFileToIPFS only, with a limited number of uses.
//   VITE_IPFS_GATEWAY   https gateway used to build the on-chain URI (default https://ipfs.io/ipfs/)
export const PINATA_JWT = (import.meta.env.VITE_PINATA_JWT || "").trim();
export const IPFS_GATEWAY = (import.meta.env.VITE_IPFS_GATEWAY || "https://ipfs.io/ipfs/").trim();
export const METADATA_STORAGE_CONFIGURED = Boolean(PINATA_JWT);
