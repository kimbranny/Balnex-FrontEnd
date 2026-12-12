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
`VITE_ENABLE_MAINNET_FEES` (fees blocked on Mainnet unless `true`), `VITE_TRENDING_*`, `VITE_IPFS_GATEWAY`.
One **server-side** variable, `PINATA_JWT` (no `VITE_` prefix), enables logo and metadata upload; see the next section.
Missing variables fall back to Devnet, no fees, no logo upload: none of the defaults moves real funds.
All `VITE_*` values are compiled into the public JavaScript. `PINATA_JWT` is not: only the serverless function reads it.

## Logo and metadata upload (server-side Pinata key)
The browser never holds a Pinata key. Creating a token with a logo sends the image and text to BALNEX's own serverless function,
`api/upload-metadata.js` (logic in `server/uploadMetadata.js`), which pins to Pinata with the key from the **`PINATA_JWT`**
environment variable and returns only the content ID. The page asks `GET /api/upload-metadata` whether uploads are set up
(`{ "configured": true|false }`; it never reveals the key). With no key, tokens still get on-chain name and symbol, and the Create
page says the logo isn't saved.

**Set it up (exact steps)**
1. Pinata dashboard → API Keys → New Key. Under permissions, enable **only `pinFileToIPFS`** (no admin, no unpin, no JSON endpoints).
   Optionally set a maximum number of uses and a short expiry. Copy the JWT once (it is shown only once). Don't paste it into chat, issues or commits.
2. Vercel → the project (`balnex-front-end-mikw`) → Settings → Environment Variables → Add:
   - Name: `PINATA_JWT` (exactly; **no `VITE_` prefix**), Value: the JWT, toggle **Sensitive** on.
   - Environments: tick **Production** and **Preview** (a preview used for testing needs it too).
3. If `VITE_PINATA_JWT` exists in either Vercel project, delete it. If a real key was ever stored there, it was public: revoke it in Pinata.
4. Redeploy (Deployments → ⋯ → Redeploy). Environment variable changes apply only to new deployments.
5. Optional hard rate limit: Vercel → Firewall → Rules → add a rate-limit rule for path `/api/upload-metadata` (for example 12 requests per 10 minutes per IP).
   The function has its own best-effort limit, but it is per server instance and in memory, so a Vercel rule is the dependable one.
6. Check: open `https://<your-deployment>/api/upload-metadata` in a browser. `{"configured":true}` means the variable reached the function.
   Then create a Devnet token with a logo and confirm the result in Phantom. **Neither step has been done yet; this repository's tests are mocked.**

**What the function enforces:** same-origin requests only; JSON bodies only; PNG/JPEG/WEBP identified from the file's bytes, at most 2 MB;
name ≤ 32 bytes, symbol ≤ 10 bytes, description ≤ 500 characters, no control characters; the metadata JSON is built server-side from those fields
(the browser cannot make it pin arbitrary content); 12 uploads per visitor and 240 in total per 10 minutes per server instance; a 9-second limit on Pinata;
errors are reduced to short safe messages (Pinata's replies are never forwarded; an unexpected error logs only its type).

**Known limits:** the in-memory limiter resets when an instance restarts and isn't shared between instances; a script outside a browser can forge the
`Origin` header, which is what the size caps, the limiter and the optional Firewall rule are for. Anyone can still use the endpoint within those limits, spending your Pinata quota.
`vite dev` has no `/api`, so uploads show as unavailable locally (use `vercel dev` with a `.env` containing `PINATA_JWT`, or test on a deployment).

## Why `origin` reverts between sessions
`.git/config` is rewritten when a session resumes (its modification time equals the resume time), restoring the original
URL (`kimbranny/balnex-frontend`). The canonical repository is `kimbranny/Balnex-FrontEnd` (GitHub redirects the old name);
pushes work either way. Nothing in the repository causes it; it is the sandbox provisioning step.

## Lint configuration
The config file was named `_oxlintrc.json`, which oxlint does not load (it looks for `.oxlintrc.json`). Evidence from the successful
GitHub Actions run (`npm run lint`, check-run annotations): rules reported as `unicorn(...)` fired, but the config's `plugins` list
is `["react", "oxc"]`, which would have switched the unicorn plugin off, so the file was **not** loaded and oxlint ran on defaults.
The file is now `.oxlintrc.json`. **Confirmed by the next CI run (`0ecb656`)**: it is loaded. The three `unicorn(...)` warnings are gone
(that plugin isn't in the config), and `react(...)` rules now report: `react(purity)` Trending.jsx:116, `react(only-export-components)` main.jsx:19,
`react(set-state-in-effect)` useMetric.js:32 and useNetworkCheck.js:20, `react(refs)` useMetric.js:11, and three `react-hooks(exhaustive-deps)`
in launch.js, plus the two unused-variable warnings in `tests/addLiquidity.test.mjs`. All are warnings; lint still exits 0. None were
fixed or hidden. One earlier warning, `no-control-regex` at Trending.jsx:32, no longer appears. That line deliberately strips control
characters, so nothing is lost, but it shows the explicit `plugins` list narrows oxlint's default rule set; adding more plugins
(for example `"unicorn"`) is your decision.

## Network safety
Only the exact value `VITE_SOLANA_CLUSTER=mainnet` selects Mainnet; anything else is Devnet, and a mistyped value shows a "Configuration notice".
`VITE_SOLANA_RPC` must be https (or http on localhost) or it is ignored with a notice. Before every transaction the RPC's genesis hash
is compared with the configured cluster: a different cluster always blocks; if it can't be checked, Devnet continues but **Mainnet blocks**
(nothing is sent). Phantom's own network setting can't be read by the site, so it can't be checked.

## Global single-token lifecycle lock (Devnet)

`/api/lifecycle-lock` keeps ONE shared record so only one token launch is active at a time, across wallets, browsers and devices.
It needs a shared Redis, provisioned in Vercel (Upstash Redis or Vercel KV), with these SERVER-SIDE environment variables
(no `VITE_` prefix; never put them in the frontend):

- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` and `KV_REST_API_TOKEN`)
- `SOLANA_RPC_URL_DEVNET` (optional; the server verifies mints, pools and removals itself; defaults to the public Devnet RPC)

Without the store, new Devnet launches are refused (the lock fails closed). Mainnet is not locked by this service.
Limitation: requests are same-origin only and are not wallet-signed, so the lock protects BALNEX's own app and API, not the chain.
