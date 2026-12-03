# Phantom `-32603` on pool creation: what is known, what is not, and how to find out

## What the failure looks like
Create Pool fails at the **signing** stage (`signTransaction`) with Phantom's internal error `-32603`, on a V0 transaction
that uses the Devnet lookup table `EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq` (4 instructions, 759 bytes). The fee payer
matches the wallet, the blockhash is valid, and BALNEX's own simulation and serialisation checks pass first. Phantom itself
reports that it can't estimate the fee.

## Status of the lookup-table explanation
It is a **hypothesis, not a finding**. It fits the facts (the error comes from the wallet, only for the V0+table message, after
BALNEX's own checks pass) but nothing has yet been observed that separates it from the alternatives below. No transaction
construction has been changed because of it.

## What can be learned WITHOUT a real Phantom wallet (already done / possible remotely)
- The transaction is well-formed as far as BALNEX can check: simulation passes, the fee payer is the wallet, the Raydium
  `initialize` instruction data matches what was requested, account roles and sizes are as expected (the decoded report
  in Diagnostics, `src/lib/txDiagnostics.js`, shows all of it before the wallet is asked).
- BALNEX never sends anything while diagnosing. The signing test asks the wallet to *sign only* and discards the result.
- Code review of the SDK path: the default Devnet lookup table is hard-coded in Raydium SDK 0.2.87-alpha. Whether that table
  exists and is populated on the RPC BALNEX uses is something the signing test reports (see below).

## What CANNOT be learned without a real Phantom
- Whether Phantom (any version/platform) can resolve that table, estimate the fee, or sign the message.
- Which cluster Phantom itself is set to. The wallet adapter doesn't expose it, so BALNEX can only check its own RPC endpoint.
- Whether the failure depends on Phantom's platform (mobile vs desktop extension) or version.
No mocked test can answer these. Any test that "passes" in this repository only checks BALNEX's own logic.

## How to run the diagnostic from a phone (no desktop needed)
The signing test is on the **Liquidity** page under **Wallet signing test (diagnostic, sends nothing)**.
1. Open the deployed BALNEX site in **Phantom's in-app browser** (Phantom mobile app → Browser tab → enter the site address).
   A local development server isn't reachable from a phone; the site must be hosted over HTTPS.
2. Make sure Phantom is set to **Devnet** (in Phantom settings, usually Developer Settings → Testnet Mode, then pick Solana Devnet; menu names vary by version) and connect.
3. Open Liquidity → expand **Wallet signing test** → **Run wallet signing test**.
4. Approve each prompt (up to three). Nothing is broadcast and no fee is charged. Cancelling a prompt ends the run as "incomplete".
5. Copy the result block ("Diagnostics") and send it back, together with the Phantom version and platform (iOS/Android).
6. Optionally, then try Create Pool once more and copy the failure Diagnostics too (it only signs/sends if you approve).

## How to read the three results
| Legacy | V0 (no table) | V0 + lookup table | Meaning |
|---|---|---|---|
| signed | signed | **failed** | Phantom can't handle that lookup table (not found on its network, or unsupported). Consistent with the hypothesis. |
| signed | signed | signed | Wallet and table are fine; `-32603` comes from something specific to the real pool transaction (size, account set, fee estimation). Compare the decoded report. |
| signed | signed | skipped | The table wasn't found or empty on BALNEX's RPC: the table itself is the first thing to check. |
| signed | **failed** | n/a | Phantom fails on the V0 format itself (wallet version/platform issue). |
| failed | failed | n/a | Wallet or its network setting, not the Liquidity transaction. Check Phantom is on Devnet. |
| cancelled | | | Inconclusive; run again and approve every prompt. |

## What would justify changing transaction construction
Only a result from the table above. In particular, do **not** fall back to a legacy transaction blindly: it loses the table, may
exceed the size limit, and would hide the real cause. If the "V0 + table failed" row is confirmed, the next step is a
deliberate, tested change (for example resolving the table from the RPC BALNEX uses, or building without a table when
Phantom can't use it), reviewed on its own.
