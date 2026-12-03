# Build and deployment notes

## What is verified, and how
| Claim | Evidence | Not shown by it |
|---|---|---|
| The app builds with Vite on Vercel | The GitHub commit status "Vercel – … Deployment has completed" for the commit | Anything about Phantom or live transactions |
| Offline tests pass | `npm test` (`tests/run-all.mjs`) | Live chain / wallet behaviour (all tests use mocks or static checks) |
| Clean install + lint + build + tests on a neutral machine | `.github/workflows/ci.yml` (GitHub Actions, no secrets) | Same as above |

A successful build never proves Phantom signing or Solana transactions work.

## Install reproducibility
`package-lock.json` (lockfileVersion 2) matches `package.json` for all dependencies, every entry resolves from
`registry.npmjs.org` and has an integrity hash. Use `npm ci`, never `npm install`, for builds. Node `^20.19 || >=22.12`
is required by Vite 8. `esbuild` is *not* in the lockfile; only the UI render tests need it (CI adds it without saving).

## Test command
`npm test` runs every `tests/*.test.mjs` as its own process and prints suites, assertions and **skipped** suites
separately. A suite fails if it exits non-zero, reports failed assertions, or reports none. The UI suite needs react,
react-dom and esbuild; without them it prints `SKIPPED` (not counted as passed). `BALNEX_REQUIRE_UI_TESTS=1` (or
`npm test -- --require-ui`) turns a skip into a failure; CI sets it.

## Vercel
No `vercel.json`: Vercel's Vite preset (build `vite build`, output `dist`) is used. Routing is hash-based
(`location.hash`), so no SPA rewrite rule is needed. Two Vercel projects are connected to this repository
(`balnex-front-end` and `balnex-front-end-mikw`); both reported a successful deployment for the same commit. Decide which one
is production and disconnect the other, or they will each need the same environment variables.

## Environment variables (all optional; names from `.env.example`)
`VITE_SOLANA_CLUSTER` (`devnet` default; anything other than exactly `mainnet` means Devnet, which is the safe direction),
`VITE_SOLANA_RPC` (default is Solana's public endpoint for the chosen cluster: rate-limited, so set a private RPC for Mainnet),
`VITE_AUTHORITY_FEE_SOL`, `VITE_TREASURY_WALLET` (no default; paid revocation stays disabled until set),
`VITE_ENABLE_MAINNET_FEES` (fees blocked on Mainnet unless `true`), `VITE_TRENDING_*`, `VITE_PINATA_JWT`, `VITE_IPFS_GATEWAY`.
Missing variables fall back to Devnet, no fees, no logo upload: none of the defaults moves real funds.
All `VITE_*` values are compiled into the public JavaScript.

## Pinata key exposure (needs your decision)
`VITE_PINATA_JWT` is bundled into the site, and this repository and the Vercel deployments are public, so **anyone can read the
key from the downloaded JavaScript** and use it until it is revoked (uploading files against your Pinata quota, or filling it).
It cannot pin or delete anything beyond what the key's scope allows, so the damage is bounded by how the key is scoped.
Mitigations that cost nothing:
1. Create the key with only the `pinFileToIPFS` permission, a small maximum number of uses, and (if offered) a short expiry; rotate it when it runs out.
2. Leave it unset on any deployment that doesn't need uploads (tokens then get on-chain name and symbol only).
3. Treat it as disposable: never reuse a key that has broader rights.
Lower-risk designs, **not implemented, and each needs your approval**: a small serverless function (Vercel's free tier
includes some) that holds the real key server-side and returns a short-lived upload URL or does the pinning, with basic rate
limiting; or having the person supply their own Pinata key in the browser for their own uploads.

## Why `origin` reverts between sessions
`.git/config` is rewritten when a session resumes (its modification time equals the resume time), restoring the original
URL (`kimbranny/balnex-frontend`). The canonical repository is `kimbranny/Balnex-FrontEnd` (GitHub redirects the old name);
pushes work either way. Nothing in the repository causes it; it is the sandbox provisioning step.

## Lint configuration
The repository's config file is named `_oxlintrc.json`. `oxlint` looks for `.oxlintrc.json`, so `npm run lint` most likely
runs with oxlint's defaults and ignores the two react rules configured there. Not changed here because lint cannot be run
in this environment to confirm a rename or `-c` flag works.
