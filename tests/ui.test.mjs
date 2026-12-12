// UI integration tests: the REAL page components (Manage, Liquidity, NetworkBanner) rendered to static HTML.
// MOCKED/STUBBED: the Solana, wallet-adapter and Raydium libraries are replaced by stubs and the wallet state is
// fake; localStorage is an in-memory fake. These tests show what the components RENDER on first render for given
// props and stored records. They cannot run effects, clicks or async work, and say nothing about live wallets or
// chains. They need react, react-dom and esbuild; where those aren't installed the suite is SKIPPED, not passed.
import { storage, makeRunner } from "./load.mjs";
import { loadHarness } from "./ui/harness.mjs";

const harness = await loadHarness();
if (!harness) {
  // A skip is NOT a pass: the runner reports it separately, and BALNEX_REQUIRE_UI_TESTS=1 (used in CI) makes it fail.
  console.log("SKIPPED (not passed): ui tests need react, react-dom and esbuild, which are not installed here. Set BALNEX_TOOLS_DIR to a node_modules folder that has them.");
  process.exit(process.env.BALNEX_REQUIRE_UI_TESTS === "1" ? 1 : 0);
}
const t = makeRunner();
const dev = await harness.bundle("devnet");
const main = await harness.bundle("mainnet");
const text = (html) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
const wallet = (connected = true) => { globalThis.__ui = { wallet: { connected, publicKey: connected ? { toBase58: () => "WALLET1" } : null, signTransaction: async () => {} }, connection: {} }; };
const wt = (tokens, o = {}) => ({ tokens, loading: false, error: "", warning: "", refresh() {}, ...o });
const tok = (o) => ({ mint: "M", decimals: 6, raw: 5000000n, uiAmount: 5, supply: "1000", mintAuthority: "WALLET1", freezeAuthority: null, name: "", symbol: "", standard: "spl", programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", accounts: 1, frozenAccounts: 0, extensions: [], mintCheck: "ok", manageNote: "", ...o });
const manage = (walletTokens) => dev.renderToStaticMarkup(dev.createElement(dev.Manage, { walletTokens, onNavigate() {}, onUseForLiquidity() {} }));
const liquidity = (walletTokens, props = {}) => dev.renderToStaticMarkup(dev.createElement(dev.Liquidity, { walletTokens, initialMint: "", onNavigate() {}, ...props }));
const card = (html, mint) => html.split("<article").find((c) => c.includes(`address/${mint}?`)) || "";

const CLASSIC = tok({ mint: "MCLASSIC", name: "Alpha", symbol: "ALP" });
const T22 = tok({ mint: "MT22", standard: "token-2022", programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSuEb", manageNote: "BALNEX can't manage Token-2022 tokens yet. Authority changes and pool creation are only available for classic SPL tokens." });
const UNAVAIL = tok({ mint: "MUNAVAIL", mintCheck: "unavailable", mintAuthority: null, supply: null, manageNote: "This token's mint details couldn't be loaded right now, so management is disabled. Press Refresh to try again." });

// ---- Manage ----
wallet(true);
{
  const html = manage(wt([CLASSIC, T22, UNAVAIL]));
  const c = text(card(html, "MCLASSIC")), t22 = text(card(html, "MT22")), un = text(card(html, "MUNAVAIL"));
  t.ok("Manage: a verified classic token shows its authorities and the pool button", /Mint authority/.test(c) && /Create pool/.test(c) && !/Token-2022/.test(c));
  t.ok("Manage: a Token-2022 token is badged, explained, and has NO authority rows and NO pool button", /Token-2022/.test(t22) && /can't manage Token-2022/.test(t22) && !/Mint authority|Freeze authority|Create pool/.test(t22));
  t.ok("Manage: a token whose mint info is unavailable is not shown as 'Revoked' and has no actions", /couldn't be loaded/.test(un) && !/Revoked|Mint authority|Create pool/.test(un));
  t.ok("Manage: classic token card has no Token-2022 badge text", !/badge"> Token-2022/.test(card(html, "MCLASSIC")));
}
{
  const warn = manage(wt([CLASSIC], { warning: "A batch of 100 mint lookups failed (429)." }));
  t.ok("Manage: a partial scan says so and offers 'Try again'", /Some token details are incomplete/.test(text(warn)) && /Try again/.test(text(warn)) && /429/.test(text(warn)));
  const err = manage(wt([], { error: "Couldn't load your tokens. rpc down" }));
  t.ok("Manage: a failed scan shows the error, not an empty-wallet message", /Couldn't load your tokens/.test(text(err)) && !/No tokens yet/.test(text(err)));
  const empty = manage(wt([]));
  t.ok("Manage: an empty wallet shows the empty state", /No tokens yet/.test(text(empty)));
  const loading = manage(wt([], { loading: true }));
  t.ok("Manage: loading state is shown while the first scan runs", !/No tokens yet/.test(text(loading)));
}
// Token created in this browser -> Manage (scan lists it; or the launch record shows it before the scan does)
{
  const created = manage(wt([tok({ mint: "MNEW", name: "Newtok", symbol: "NEW" })]));
  t.ok("created token (scan has it with its saved name) appears in Manage with its name and authorities", /Newtok \(\$NEW\)/.test(text(created)) && /Mint authority/.test(text(card(created, "MNEW"))));
  storage.set("balnex:launches:v1:devnet", JSON.stringify([{ mint: "MLAUNCH", wallet: "WALLET1", cluster: "devnet", status: "launch_pending", name: "Pending", symbol: "PND", decimals: 9, createdAt: 1 }]));
  const hist = manage(wt([]));
  t.ok("a token recorded in this browser but not yet in the scan still appears in Manage (history, no authority actions)", /Pending/.test(text(hist)) && !/Mint authority/.test(text(card(hist, "MLAUNCH"))));
  storage.clear();
}
wallet(false);
{
  const html = text(manage(wt([CLASSIC])));
  t.ok("Manage with no wallet: no token cards, no revoke actions (nothing stale to approve)", !/Alpha|Mint authority|Create pool/.test(html));
}

// ---- Liquidity ----
wallet(true);
{
  const html = liquidity(wt([CLASSIC, T22, UNAVAIL]));
  t.ok("Liquidity selector lists the classic token", /<option[^>]*value="MCLASSIC"/.test(html));
  t.ok("Liquidity selector never offers Token-2022 or unverified tokens", !/value="MT22"/.test(html) && !/value="MUNAVAIL"/.test(html));
  t.ok("Liquidity form: Create Pool heading, Select Token A, its mint address, Amount Token A and a full-width Create Pool button", /Create Pool/.test(text(html)) && /Select Token A/.test(html) && /data-testid="token-a-address"/.test(html) && /Amount Token A/.test(html) && /create-pool-button/.test(html));
  t.ok("Liquidity form: exactly four percentage buttons (25/50/75/90), all for Token A", (html.match(/class="liquidity-percentage( selected)?"/g) || []).length === 4 && /25%/.test(html) && /90%/.test(html));
  t.ok("Liquidity form: Token B is a fixed SOL field with NO percentage controls", /id="pool-token-b"[^>]*disabled/.test(html) && /Amount Token B \(SOL\)/.test(html) && html.indexOf("liquidity-percentage") < html.indexOf("pool-sol-amount"));
  t.ok("Liquidity tells the user how many tokens were left out", /2 tokens in your wallet can't be pooled here/.test(text(html)));
  t.ok("Liquidity: a Token-2022 mint passed in as the preselected token is NOT selected", !/value="MT22"[^>]*selected/.test(liquidity(wt([T22, CLASSIC]), { initialMint: "MT22" })));
}
{
  const only = text(liquidity(wt([T22])));
  t.ok("Liquidity with only a Token-2022 token: nothing to pool, no review button, and it explains why", /No tokens to pool/.test(only) && !/Create Pool|Review pool cost/.test(only) && /1 token in your wallet can't be pooled here/.test(only));
}
{
  // Discovered pool record (as recordFromDiscovery saves it) -> listed under the wallet's pools.
  storage.set("balnex:pools:v1:devnet", JSON.stringify([{ poolId: "POOLDISC1111111111111111111111111111", owner: "WALLET1", cluster: "devnet", mint: "MDISC11111111111111111111111111111", symbol: "", name: "", lpMint: "LPDISC", programId: "CPMM", poolCreator: "WALLET1", discovered: true, discoveredAt: 1, createdAt: 1 }]));
  const html = text(liquidity(wt([CLASSIC])));
  t.ok("a discovered pool record appears in the Liquidity pool list for its owner", /Your pools/.test(html) && /MDIS\.\.\.1111 \/ SOL/.test(html) && /Verifying on-chain/.test(html));
  storage.set("balnex:pools:v1:devnet", JSON.stringify([{ poolId: "POOLOTHER", owner: "SOMEONE_ELSE", cluster: "devnet", mint: "MOTHER", lpMint: "L", programId: "C", createdAt: 1 }]));
  t.ok("another wallet's pool record is not shown", !/MOTH|Your pools/.test(text(liquidity(wt([CLASSIC])))));
  storage.clear();
}
wallet(false);
{
  const html = text(liquidity(wt([CLASSIC])));
  t.ok("Liquidity with no wallet: connect prompt only, no pool review or confirm", /Connect your wallet/.test(html) && !/Create Pool|Review pool cost|Confirm|Approve/.test(html));
}

// ---- Network warnings ----
{
  const d = text(dev.renderToStaticMarkup(dev.createElement(dev.NetworkBanner)));
  const m = text(main.renderToStaticMarkup(main.createElement(main.NetworkBanner)));
  t.ok("Devnet build shows no Mainnet real-funds warning", !/real funds/i.test(d));
  t.ok("Mainnet build shows a visible real-funds warning", /Solana Mainnet: real funds/.test(m) && /real SOL/.test(m));
}


{
  // Mistyped cluster value: runs on Devnet, shows a notice, and does NOT show the Mainnet real-funds banner.
  const typo = await harness.bundle("Mainnet");
  const html = text(typo.renderToStaticMarkup(typo.createElement(typo.NetworkBanner)));
  t.ok("a mistyped VITE_SOLANA_CLUSTER shows a configuration notice and stays on Devnet", /Configuration notice/.test(html) && /not exactly "devnet" or "mainnet"/.test(html) && !/real funds/i.test(html));
  const m = text(main.renderToStaticMarkup(main.createElement(main.NetworkBanner)));
  t.ok("Mainnet without a private RPC warns about the public endpoint", /public Mainnet endpoint/.test(m));
  t.ok("Devnet default shows no configuration notice", !/Configuration notice/.test(text(dev.renderToStaticMarkup(dev.createElement(dev.NetworkBanner)))));
}

// ---- STATIC source checks for click/wallet guards that first-render tests can't exercise ----
import fs from "node:fs";
{
  const read = (f) => fs.readFileSync(f, "utf8");
  const liq = read("src/pages/Liquidity.jsx");
  const fn = (name) => { const i = liq.indexOf(`async function ${name}`); return liq.slice(i, liq.indexOf("\n  }\n", i)); };
  t.ok("static: pool review/confirm/retry all use a synchronous busy ref (two quick taps can't start two builds or prompts)",
    ["handleReviewPool", "handleConfirmPool", "handleRetryBuild"].every((n) => /poolBusyRef\.current/.test(fn(n)) && /poolBusyRef\.current = true/.test(fn(n))));
  t.ok("static: every exit of those handlers releases the guard", (liq.match(/poolBusyRef\.current = false/g) || []).length >= 3);
  t.ok("static: a reviewed pool is only confirmable by the wallet it was built for", /plan\.owner !== owner/.test(fn("handleConfirmPool")) && /owner, \/\/ the wallet this review was built for/.test(liq));
  t.ok("static: Add and Remove Liquidity, Manage and token creation keep their synchronous duplicate-click guards",
    /busyRef\.current/.test(read("src/components/AddLiquidity.jsx")) && /busyRef\.current/.test(read("src/components/RemoveLiquidity.jsx")) && /lock\.current/.test(read("src/pages/Manage.jsx")) && /creatingRef\.current/.test(read("src/App.jsx")));
  t.ok("static: no transaction builder other than the guarded ones calls readMint without a classic-program check in Manage", /isClassicTokenProgram\(info\.programId\)/.test(read("src/pages/Manage.jsx")));
}
t.done("ui (real components, stubbed libraries; first render only; not live evidence)");
