# Vercel: audit and consolidation plan

## Update 2026-12-04: `balnex-front-end-mikw` confirmed as the intended project
Audit limits: this environment has no Vercel access (the egress proxy refuses vercel.com and *.vercel.app, and there is no Vercel token),
so settings, environment variables, domains and the Production deployment could **not** be inspected. Only GitHub-side evidence is used.

| Question | Answer | Source |
|---|---|---|
| Repository linked | `kimbranny/Balnex-FrontEnd`, both projects, repo root (`rootDirectory` null), same Vercel team | Vercel bot comments on PRs #1/#2 |
| Branch preview of this branch up to date? | **Yes**: `-mikw` reported "Deployment has completed" for `587d799` (HEAD) and `0ecb656` | GitHub commit statuses |
| Production branch | **Unknown.** Vercel's default is the repo default branch, `main`; nothing seen suggests it was changed | not visible |
| Production domain / URL | **Unknown** (not visible from GitHub) | not visible |
| Commit in Production | **Unknown.** If Production Branch is `main` it is `54a9721` (2026-11-29), which lacks the whole feature set below | inference |
| Environment variables | **Not visible.** Names the app reads: see `.env.example` / `docs/DEPLOYMENT.md`; all optional | not visible |
| Network of the preview that produced your failure report | Devnet: Create Pool reached the wallet-signing stage, which happens only after BALNEX's RPC genesis-hash check matched the configured cluster, and the report shows Devnet accounts. This is the **Preview** environment, not necessarily Production | your attached diagnostic |

Feature presence, `main` (`54a9721`) vs `feature/balnex-functional-platform` (checked by file existence, not behaviour):
network guard `network.js`, token creation module, metadata `tokenMetadata.js`, wallet scan `walletScan.js`, pool discovery `poolDiscovery.js`,
pool recovery `poolRecovery.js`, `addLiquidity.js`, `removeLiquidity.js`, `liquidityGuard.js`, signing diagnostics `txDiagnostics.js` /
`walletSelfTest.js`, `configCheck.js`, CI workflow, `.oxlintrc.json`: **all absent from `main`, all present on the feature branch.**
Present on both: `txRunner.js`, `pools.js`, `market.js` (Trending), `launch.js`. Code being deployed says nothing about whether it works on-chain.

### Proposed change, **needs your approval** (nothing was changed)
Goal: make `balnex-front-end-mikw`'s Production serve the feature branch without merging or touching `main`.
- Option A (least invasive, reversible): Dashboard → `balnex-front-end-mikw` → Deployments → the latest deployment of
  `feature/balnex-functional-platform` (commit `587d799` or newer) → ⋯ → **Promote to Production**. Production then serves exactly that build; new pushes to
  the branch do not update it, and it is replaced by the next `main` push if Production Branch is still `main`.
- Option B: Settings → Git → **Production Branch** = `feature/balnex-functional-platform`. Every push to that branch then goes live automatically.
- Option C (permanent): decide the merge of the feature branch into `main` (diverged, 14 ahead / 19 behind, so a real merge decision), then deploy `main`.
Before either: in Settings → Environment Variables, check (names only) that **Production** has `VITE_SOLANA_CLUSTER=devnet`, and no `VITE_PINATA_JWT` (uploads now use the server-side `PINATA_JWT`; see `docs/DEPLOYMENT.md`).

Evidence available without access to the Vercel dashboard is limited to what GitHub shows. **Nothing was changed, disconnected or deleted.**

## What the evidence shows
- Two Vercel projects are connected to `kimbranny/Balnex-FrontEnd`: **`balnex-front-end`** and **`balnex-front-end-mikw`** (the
  `-mikw` suffix is what Vercel adds when a name is taken, which suggests `balnex-front-end` was created first).
- **Both build every commit and every branch**: both report "Deployment has completed" on `main` (`54a9721`) and on this branch
  (`9eb266a`, `dc80d22`). So both deploy from the same branches.
- The failure report you sent was served from `balnex-front-end-mikw-git-feat-…vercel.app`, i.e. the **`-mikw`** project's preview of the
  feature branch. Which project's *production* URL you share publicly is not visible from GitHub.
- **`main` is not an ancestor of `feature/balnex-functional-platform`**: they diverged 14 commits ahead / 19 behind
  (`main` = `54a9721` "Re-apply signing pipeline fix and liquidity analytics without the lock", same commit as `rollback/remove-global-lock`).
  `main` lacks all the recent work (wallet scan, discovery, metadata, diagnostics). **Any Production deployment, in either project, that
  follows `main` is serving the old code.** All real-wallet testing so far used the branch preview, not production.
- Could not be determined from here (needs the dashboard): each project's Production Branch, Production Domain, environment variable
  names and values, and which commit its Production deployment serves. Project URLs were not fetched (not provided by you).

## Recommendation
Keep **one** project as production and treat the other as a duplicate. Unless one of them already holds the domain you publish,
keep **`balnex-front-end`** (the original name). Do not merge `main` and the feature branch, or change the Production Branch, until
you have decided which code is meant to go live (that is a product decision; it needs your approval).

## Steps (do these in the Vercel dashboard; the mobile site works)
1. For each project: **Settings → Git** (connected repo, Production Branch), **Settings → Domains** (which project holds the
   address you share), **Deployments** (open the latest "Production" one and note its commit SHA and whether it equals `54a9721`),
   **Settings → Environment Variables** (write down the *names* per environment; compare the two projects; don't copy values into chat).
2. Choose the canonical project (the one holding your public domain; otherwise `balnex-front-end`).
3. Make its environment variables complete: at least `VITE_SOLANA_CLUSTER` (`devnet` until launch), `VITE_SOLANA_RPC` for
   any Mainnet use, and, for logo upload, the server-side `PINATA_JWT` (never `VITE_PINATA_JWT`; see `docs/DEPLOYMENT.md`).
4. In the other project: **Settings → Git → Disconnect** (reversible; the project and its history remain). Wait a few days, then delete it if nothing needs it.
5. Decide, with me, what `main` should contain (merge the feature branch, or retarget the Production Branch), then redeploy production and confirm its commit SHA.
6. If either project ever had a real `VITE_PINATA_JWT`, revoke and rotate it in Pinata (see `docs/DEPLOYMENT.md`).
