# BALNEX

Solana token launcher: create an SPL token, set its authorities, create a Raydium CPMM pool and manage
liquidity. React 19 + Vite, `@solana/web3.js`, wallet-adapter (Phantom), Raydium SDK v2. Runs on Devnet
by default.

## Run locally

```bash
npm install
cp .env.example .env     # then set VITE_SOLANA_RPC (see below)
npm run dev
npm test                 # plain-Node unit tests (mocked data, no network)
npm run lint
npm run build
```

## Configuration (`.env.example` lists everything)

| Variable | Where | Purpose |
|---|---|---|
| `VITE_SOLANA_CLUSTER` | build | `devnet` (default) or `mainnet` |
| `VITE_SOLANA_RPC` | build, **public** | Private RPC URL. **Required for pool creation.** If missing, invalid or on the wrong network the site shows a configuration error and pauses pool creation instead of silently using Solana's rate-limited public RPC. |
| `VITE_ALLOW_PUBLIC_RPC` | build | `true` allows the public RPC (local development only). |
| `PINATA_JWT` | Vercel function, **server-only** | Enables logo/description/link hosting on IPFS through `api/metadata.js`. Without it the form says hosting is unavailable and the token gets only its on-chain name and symbol. |
| `PINATA_GATEWAY` | Vercel function | Optional dedicated IPFS gateway (`https://<name>.mypinata.cloud/ipfs`). |
| `VITE_AUTHORITY_FEE_SOL`, `VITE_TREASURY_WALLET`, `VITE_ENABLE_MAINNET_FEES` | build | Authority-revocation fees. Disabled until a treasury wallet is set. |

`VITE_*` values are bundled into the public site and visible to anyone. Never put an unrestricted secret
in one; use an RPC key restricted to your domain and Devnet. Changing a Vercel variable only affects
**new** builds: redeploy after changing it, and enable it for the Preview and/or Production environments
you test. Two Vercel projects deploying this repo have separate variables.

## Layout

- `src/lib/rpc.js`, `rpcConfig.js` – shared RPC client (concurrency cap, bounded 429 retries, no retry of sends), endpoint validation
- `src/lib/txRunner.js` – staged sign / send / confirm runner (one wallet request per attempt, no automatic fallbacks)
- `src/lib/raydium.js`, `pools.js`, `liquidityMath.js` – CPMM preparation, on-chain verification, amounts
- `src/lib/offchainMetadata.js`, `api/metadata.js` – metadata validation and the IPFS upload route
- `src/pages/` – Liquidity, Manage (authorities/tokens), Trending; `src/components/` – pool dashboard, removal, banners

## Safety notes

Nothing is signed or sent without an explicit click. Failed preparation never marks a token or pool as
created. Success is only shown after the transaction is confirmed on-chain.
