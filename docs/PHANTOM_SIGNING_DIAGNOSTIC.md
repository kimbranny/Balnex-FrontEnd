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

## Evidence from a real failure report (Create Pool, 2026-12-03, deployed Vercel preview)
Facts the report establishes (from BALNEX's own RPC; nothing was sent: `submitted: false`):
- Failure stage `signing`, method `signTransaction`, wallet error `-32603` "Unexpected error"; V0 message, 4 instructions, 759 of 1232 bytes.
- The lookup table `EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq` **exists on BALNEX's RPC**, is owned by the lookup-table program, is active
  (not deactivated), holds 41 addresses, and all 6 indexes the message uses are in range and resolve to the expected accounts
  (wSOL mint, rent sysvar, AMM config, pool authority, associated-token program, create-pool fee account). This **rules out**
  "the table is missing or broken on the RPC BALNEX uses". It does **not** show what Phantom's own network connection can resolve.
- Fee payer is the connected wallet (balance ~4.98 SOL), blockhash valid, all programs exist and are executable, the RPC's fee estimate works,
  and the decoded Raydium `initialize` account roles line up with the CPMM layout.
Not established: why Phantom returns `-32603`. The lookup-table-in-Phantom explanation remains a hypothesis.
One alarm in that report was a **false positive**: "wrapped-SOL account funded with 300754475, expected 302039280". The diagnostic
compared against a hard-coded rent figure; it now reads the rent minimum from the RPC (and skips the check if it can't).
That report came from an older build (its message text predates this fix), so a newer run is needed to see the corrected comparison.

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
The signing test is on the **Liquidity** page under **Wallet signing test (diagnostic, sends nothing)**. It asks the wallet to
**sign** harmless 1-lamport self-transfers (to your own address) and then throws the signed result away. BALNEX does not
give that code a send function, so a signature from it cannot reach the network and no fee is charged.

1. Open the **deployed BALNEX site (HTTPS)** inside **Phantom's in-app browser** (Phantom mobile app → Browser tab → enter the
   site address). A local development server isn't reachable from a phone. In an ordinary mobile browser BALNEX can only sign
   if Phantom connects to it; whether the connect button hands over to Phantom there has **not been verified** here, so the
   in-app browser is the reliable route.
2. Set Phantom to **Devnet** (in Phantom settings, usually Developer Settings → Testnet Mode, then pick Solana Devnet; menu names
   vary by version) and connect.
3. Open Liquidity → expand **Wallet signing test** → **Run wallet signing test**.
4. Approve every prompt (up to three: legacy, V0, V0 with lookup table). Cancelling any prompt ends the run as incomplete.
5. Copy the whole result block (the "Diagnostics" section) and send it back.

Do **not** use Create Pool as part of this test: if signing succeeded there it would really send a transaction.

## What to capture (especially if a test fails)
- The full Diagnostics block: for each test the `format`, `result`, `code`, `message` and `errorName`, plus the lookup-table
  address and whether it was found.
- Phantom version and platform (iOS or Android) and which browser you used.
- Which network Phantom shows as selected, and the time of the run.
- A screenshot of any Phantom error screen.

## How to read the results (and when NOT to conclude anything)
| Legacy | V0 (no table) | V0 + lookup table | What it does and doesn't tell you |
|---|---|---|---|
| signed | signed | **failed** | Phantom signs plain V0 but not a V0 that uses this table. That **supports** the lookup-table explanation; it is still a small test message, not the real pool transaction, so it is evidence rather than proof. |
| signed | signed | signed | Phantom can sign V0 with this table. The table is **not shown to be the problem** for such a message. The real 759-byte pool transaction differs (size, account set, fee estimation), so the cause remains open: compare it with the decoded report. |
| signed | signed | skipped | The table wasn't found on BALNEX's RPC (or is empty). That is a finding about the RPC/network, not about Phantom. |
| signed | **failed** | not run | Phantom fails on the V0 format itself (wallet version/platform). |
| failed | failed | not run | Wallet or its network setting; check Phantom is on Devnet. Says nothing about the pool transaction. |
| any cancelled, or a mix of unexpected results | | | **Inconclusive.** Run again and approve every prompt. No cause should be named from it. |
A single run on one phone and one Phantom version also can't show the result holds on other versions or platforms.

## What would justify changing transaction construction
Only a result from the table above. In particular, do **not** fall back to a legacy transaction blindly: it loses the table, may
exceed the size limit, and would hide the real cause. If the "V0 + table failed" row is confirmed, the next step is a
deliberate, tested change (for example resolving the table from the RPC BALNEX uses, or building without a table when
Phantom can't use it), reviewed on its own.

## Hardening (Batch 16)
- Only `signTransaction` is used. The test gets a connection restricted to four read-only calls (`getLatestBlockhash`, `isBlockhashValid`,
  `getAddressLookupTable`, `getGenesisHash`); send, simulate, airdrop and confirm calls throw "Blocked" and are never reached.
- Each message is checked before the wallet is asked: one System transfer of exactly 1 lamport from the wallet to itself, wallet is sole signer
  and fee payer, no extra accounts. The lookup-table test adds exactly one read-only table account. Anything else is `refused`, wallet not asked.
- Each test gets its own fresh blockhash, confirmed valid by the network.
- Each result records `code`, `message`, `errorName`, `raw` (the wallet's own error object, cut to 700 chars), `blockhash`, `lastValidBlockHeight`,
  plus `environment` and `generatedAt` for the whole run. A failure in one test does not stop the others.
- Evidence so far: Phantom 26.44.0 (56937), Android, the real Create Pool V0+lookup-table message fails at signTransaction with -32603. The
  three-way result above is still **pending a real-device run**; mocked tests only prove BALNEX cannot submit.

## Step 1 (Batch 17): ordinary-account lookup-table test and cluster/RPC probe
Real-device result that prompted it (Samsung SM-A065F, Android 16, Phantom 26.44.0 (56937), app cluster Devnet): legacy SIGNED, V0 without
a lookup table SIGNED, V0 with table `EFhMuDw1PKEuckuFRW9PavNfTH4LKP5uKHgyXDmWpFCq` FAILED (-32603). The account taken from the table in that
test, `DRaya7Kj3aMWQSy19kSjvmuwq9docCHofyP9kanQGaav`, is the Raydium SDK's Devnet AMM v4 **program** ID.
- New test `v0-alt-ordinary`: identical to `v0-alt` but the read-only table account is the first existing, non-executable account among the
  table's first 30 entries (chosen by a read-only `getMultipleAccountsInfo`). Skipped honestly if there is none. Same safety guard, sign-only.
- New `probe` block (read-only, BALNEX's own RPC): configured cluster, RPC origin only (no path/query/key), genesis hash and the cluster it
  maps to, slot, node version, and the table's existence, active state, address count and the first 10 accounts with their executable flag.
- The probe cannot see which network **Phantom** is set to; the report says so. That is a manual check (below).
- Reading the four results (evidence, not proof): both ALT tests fail -> the program account is not the cause; Phantom can't resolve this table
  (often: it is on another network) or can't sign lookup-table messages at all. Only the program-account test fails -> the program account is
  what Phantom rejects. Both sign -> -32603 comes from something specific to the pool transaction.
- Allowed RPC calls are now seven reads: the earlier four plus `getSlot`, `getVersion`, `getMultipleAccountsInfo`. Nothing that sends or simulates.

## Real-device result, Step 1 (2026-12-05, Phantom 26.44.0 (56937), Android 16, Samsung SM-A065F)
- Phantom's own screen: Developer Settings, Testnet Mode ON, Solana Devnet selected (screenshot taken right after the run).
- BALNEX's RPC (devnet.helius-rpc.com) is Devnet (genesis EtWTRABZ...), table `EFhMuDw1...` exists, active, 41 addresses.
- legacy SIGNED, V0 SIGNED, V0+table (program account, index 0) FAILED -32603, V0+table (ordinary account USDCoct..., index 10, owner SPL Token) FAILED -32603.
- Consequences: the program account is not the cause; "Phantom is on the wrong network" is not supported by Phantom's own setting.
- CONFOUND found in the diagnostic: both table tests give the System transfer a THIRD account. Phantom may reject that shape regardless of the
  table. The new control test `v0-extra-static` sends the same extra account as a plain static key with no table to separate the two.
- Also: a Create Pool attempt 3 minutes before the run reached Phantom's approval and ended with code 4001 (user rejected), not -32603.
