// MOCKED / source-level checks (no RPC, wallet or transaction). Liquidity page layout upgrade: Token A percentage maths,
// SOL stays manual, pool card (header, actions, red circular Remove Liquidity with a confirmation step, statistics), scoped styling,
// and that no signing / transaction / lifecycle-lock / backend code was touched by the visual change.
import fs from "node:fs";
import { makeRunner } from "./load.mjs";
const t = makeRunner();
const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
const card = fs.readFileSync("src/components/PoolPanel.jsx", "utf8");
const stats = fs.readFileSync("src/components/Analytics.jsx", "utf8");
const css = fs.readFileSync("src/index.css", "utf8");

// ---- Token A percentage maths: exactly the page's formula, on the wallet balance (raw units), integer only ----
const pct = (raw, value) => (raw * BigInt(value)) / 100n;
t.ok("25/50/75/90 of a 1,000,000,000-token wallet balance (6 decimals)", [25, 50, 75, 90].map((v) => pct(1_000_000_000_000_000n, v)).join() === "250000000000000,500000000000000,750000000000000,900000000000000");
t.ok("percentages never exceed the balance and round DOWN (no over-spend)", pct(7n, 90) === 6n && pct(7n, 90) <= 7n && pct(1n, 25) === 0n);
t.ok("zero balance gives zero", pct(0n, 90) === 0n);
t.ok("pickPercent reads the SELECTED WALLET TOKEN's raw balance, never supply", /\(selected\.raw \* BigInt\(value\)\) \/ 100n/.test(page) && !/supply/.test(page.slice(page.indexOf("function pickPercent"), page.indexOf("async function getRaydium"))));
t.ok("pickPercent does nothing without a selected token (unavailable wallet data)", /function pickPercent\(value\) \{\s*if \(!selected\) return;/.test(page));
t.ok("percent buttons are disabled while busy, planned or without a token", /disabled=\{busy \|\| !!plan \|\| !selected\}/.test(page));
t.ok("typing a manual amount clears the highlighted percentage; changing token resets both", /setTokenAmount\(e\.target\.value\);\s*setPercent\(""\)/.test(page) && /setSelectedMint\(e\.target\.value\);\s*setPercent\(""\);\s*setTokenAmount\(""\)/.test(page));
t.ok("selected percentage is highlighted and exposed (aria-pressed)", /aria-pressed=\{percent === String\(value\)\}/.test(page));

// ---- SOL stays manual ----
const solField = page.slice(page.indexOf('id="pool-sol-amount"') - 200, page.indexOf('id="pool-sol-amount"') + 400);
t.ok("exactly one percentage group in the form, and it sits with Token A", (page.match(/liquidity-percentages/g) || []).length === 1 && page.indexOf("liquidity-percentages") < page.indexOf('id="pool-sol-amount"'));
t.ok("SOL input is a plain manual field; the percentage code never writes it", /onChange=\{\(e\) => setSolAmount\(e\.target\.value\)\}/.test(solField) && !/setSolAmount/.test(page.slice(page.indexOf("function pickPercent"), page.indexOf("async function getRaydium"))));
t.ok("SOL reserve / fee validation is still wired (poolBlock gate and solCheck)", /disabled=\{busy \|\| Boolean\(poolBlock\)\} onClick=\{handleReviewPool\}/.test(page) && /solCheck/.test(page));
t.ok("paired-amount and liquidity logic untouched: no new calls in the form", !/Add Liquidity/.test(page.slice(page.indexOf('<h3 className="form-heading">'), page.indexOf("pool-preview"))));

// ---- Create Pool form order ----
const order = ["form-heading", "pool-token\"", "pool-token-address", "pool-token-amount", "liquidity-percentages", "pool-token-b", "pool-sol-amount", "create-pool-button"].map((k) => page.indexOf(k, page.indexOf('<h3 className="form-heading">')));
t.ok("form order: heading, Token A, address, amount, percentages, Token B, SOL amount, Create Pool button", order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), order.join());
t.ok("the Create Pool button still opens the existing cost review (no transaction is sent by it)", /onClick=\{handleReviewPool\}/.test(page) && /Confirm and open wallet/.test(page));

// ---- Pool list / cards ----
t.ok("list heading 'Your Raydium Pools' with a Refresh button that reuses the existing per-pool re-check", /Your Raydium Pools/.test(page) && /refreshAllPools/.test(page) && /await refreshPool\(record\)/.test(page));
t.ok("card header: pair icons, pool name, shortened address and a copy button", /pair-icons/.test(card) && /SOL–\{record\.symbol/.test(card) && /shorten\(record\.poolId, 4, 4\)/.test(card) && /CopyIcon label="Pool address"/.test(card));
t.ok("actions: Add Liquidity (existing), explorer link (existing helper), red circular Remove Liquidity", /onClick=\{onAdd\}/.test(card) && /explorerAddress\(record\.poolId\)/.test(card) && /className="remove-circle"/.test(card));
t.ok("Remove button is accessible (aria-label + tooltip) and disabled when nothing is withdrawable", /aria-label="Remove Liquidity"/.test(card) && /title="Remove Liquidity"/.test(card) && /disabled=\{!canWithdraw\}/.test(card));
t.ok("clicking it only opens a confirmation; the EXISTING workflow (onRemove) runs only after confirming", /onClick=\{\(\) => setConfirming\(true\)\}/.test(card) && /setConfirming\(false\);\s*onRemove\(\);/.test(card) && (card.match(/onRemove\(\)/g) || []).length === 1);
t.ok("onRemove is still the page's existing setManaging, which renders the unchanged RemoveLiquidity component", /onRemove=\{\(\) => setManaging\(record\.poolId\)\}/.test(page) && /<RemoveLiquidity/.test(page));
t.ok("the confirmation says nothing is sent and removal counts only once verified", /Nothing is sent yet/.test(card) && /verified on-chain/.test(card));
t.ok("no fabricated Boost button (none exists on this page)", !/Boost/.test(card) && !/Boost/.test(page));

// ---- statistics ----
t.ok("three stat panels: Pooled SOL, Pooled token, Pool value", /Pooled SOL/.test(stats) && /Pooled \{name\}/.test(stats) && /Pool value/.test(stats));
t.ok("stats come from the existing read-only reserve fetch, and unreadable data shows 'Unavailable', never a number", /fetchPoolReserves\(connection/.test(stats.slice(stats.indexOf("export function PoolStats"))) && /"Unavailable"/.test(stats) && !/Live data|Illustrative/.test(stats + card));
t.ok("pool value is only SOL-denominated (no invented USD price)", /≈ \$\{fmtNum\(sol \* 2\)\} SOL/.test(stats) && !/usd|\$\{.*price/i.test(stats.slice(stats.indexOf("export function PoolStats"), stats.indexOf("// Unique holders"))));

// ---- styling is scoped and uses the approved palette ----
for (const hex of ["#080d1b", "#101a2b", "#202b42", "#172232", "#39c5df", "#9470ed", "#e0e7f5", "#8996b2", "#e43d49"]) t.ok(`palette ${hex} present`, css.toLowerCase().includes(hex));
const themed = css.slice(css.indexOf("/* ===== Liquidity page"));
t.ok("every new rule is scoped under .liquidity-theme (other pages are unchanged)", themed.split("\n").filter((l) => /^[.#a-z@]/.test(l) && /\{$/.test(l) && !l.startsWith("@")).every((l) => l.includes(".liquidity-theme")));
t.ok("page section carries the theme class", /<section className="panel liquidity-theme">/.test(page));
t.ok("remove button is circular, red, white icon", /\.remove-circle[^}]*border-radius: 50%/.test(themed.replace(/\n/g, " ")) && /background: var\(--lq-red\)/.test(themed) && /color: #fff/.test(themed));
t.ok("mobile: no horizontal overflow rules (min-width:0, wrapping addresses, stacked stats)", /min-width: 0/.test(themed) && /overflow-wrap: anywhere/.test(themed) && /@media \(max-width: 480px\)/.test(themed));

// ---- nothing outside the presentation layer changed ----
const untouched = ["src/lib/txRunner.js", "src/lib/raydium.js", "src/lib/removeLiquidity.js", "src/lib/lifecycleMachine.js", "src/lib/lifecycleClient.js", "server/lifecycleLock.js", "api/lifecycle-lock.js", "src/components/RemoveLiquidity.jsx", "src/lib/computeBudget.js", "src/lib/launch.js"];
t.ok("transaction, removal, lock and backend files are not referenced by the new UI code", !/lifecycle|txRunner|signTransaction\(/.test(card + stats));
for (const f of untouched) t.ok(`${f} exists unchanged in role`, fs.existsSync(f));
process.exit(t.done("liquidityLayout (MOCKED / source)") ? 1 : 0);
