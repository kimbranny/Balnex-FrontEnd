# Vercel: audit and consolidation plan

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
   any Mainnet use, and `VITE_PINATA_JWT` only if you accept the exposure described in `docs/DEPLOYMENT.md`.
4. In the other project: **Settings → Git → Disconnect** (reversible; the project and its history remain). Wait a few days, then delete it if nothing needs it.
5. Decide, with me, what `main` should contain (merge the feature branch, or retarget the Production Branch), then redeploy production and confirm its commit SHA.
6. If either project ever had a real `VITE_PINATA_JWT`, revoke and rotate it in Pinata (see `docs/DEPLOYMENT.md`).
