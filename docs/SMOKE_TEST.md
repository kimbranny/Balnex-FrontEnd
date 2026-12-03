# Real-world smoke test (Android, Devnet only)
Run this on the **deployed HTTPS site**, inside **Phantom's in-app browser**. Nothing here is automated: each transaction needs your
approval in Phantom. Use **Devnet only** and small amounts. Stop at the first step that fails and send me the Diagnostics block.
Record the transaction signature for every step that sends something.

0. **Before you start.** Note the deployment's commit (Vercel → Deployments → the one you opened) and confirm it is the branch you mean to test. Phantom → Settings → Developer Settings → Testnet Mode → Solana Devnet (menu names vary). Have ~2 Devnet SOL (airdrop in Phantom or faucet.solana.com).
1. **Open and connect.** Open the site in Phantom's browser, connect. *Expect:* no Mainnet warning, your address shown, no "RPC cluster mismatch" banner. A "Configuration notice" means a mistyped setting: stop and tell me.
2. **Confirm the network.** The page should say Devnet. In Phantom, confirm the same. If a red mismatch banner appears, stop.
3. **Harmless signing diagnostic.** Liquidity → Wallet signing test → Run. Approve up to three prompts; nothing is sent. Copy the result block (see `docs/PHANTOM_SIGNING_DIAGNOSTIC.md` for how to read it). Do **not** try Create Pool yet if any of the three failed.
4. **Create a small test token.** Create: name/symbol, 6–9 decimals, small supply, **keep** mint authority for now, add a small logo only if metadata storage is configured. Approve once. *Record:* mint address, signature. *Expect:* success message, and a "metadata verified" (or an honest "not stored") status, never a silent success.
5. **Verify.** My Tokens lists the token with the right balance and decimals; open it on the Devnet explorer (link on the card) and check name/symbol/image. A Token-2022 token, if you hold one, must show its badge and no actions.
6. **(Optional) Revoke an authority** on that token, if you want to test it (0.1 SOL fee only if a treasury is configured). *Record* the signature; the card should then read "Revoked".
7. **Create a pool.** Liquidity → pick the token, small amounts (e.g. 0.1 SOL + a small token amount), Review pool cost, read the breakdown, approve once. *Expect:* either success with a pool record, or a clear error. If Phantom shows `-32603`, copy the Technical details and stop. If the screen says the result is **uncertain**, do not retry: use "Check status" first.
8. **Discover the pool.** Reload the page, then Liquidity → "Find an existing pool" → paste the token mint → Search (read-only). *Expect:* the same pool, marked verified, and listed under your pools.
9. **Add a small amount of liquidity.** Pool → Add. Approve once. *Expect:* "LP increased" confirmation; note the LP balance before/after.
10. **Remove a small amount.** Pool → Remove, a small percentage. Approve once. *Expect:* LP decreased, token and SOL returned.
11. **Final check.** Compare final balances with the plan screens; list every signature (create, revoke, pool, add, remove) with its explorer link. Reload once more: records and balances must still match.

Report back: deployment commit, Phantom version/platform, each step pass/fail, signatures, and any Diagnostics text. A pass here shows only that this flow worked once on Devnet on that device; it says nothing about Mainnet.
