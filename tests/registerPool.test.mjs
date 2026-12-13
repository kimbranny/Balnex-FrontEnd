// MOCKED / STATIC. Register Existing Pool: the client calls run against the REAL server code with an in-memory store and a fake
// Devnet (the wallet's signMessage is a real Ed25519 signature; no transaction is created, signed, simulated or sent), and the real
// React components are rendered to static HTML with the Solana/wallet libraries stubbed (so no click or effect runs).
import fs from "node:fs";
import { makeRunner, loadSrc, storage } from "./load.mjs";
import { loadHarness } from "./ui/harness.mjs";
import { A, B, MINT, POOL, LP, drained, world, id } from "./lockWorld.mjs";
const t = makeRunner();
const C = await loadSrc("lib/lifecycleClient.js");
const fresh = (w, who = A, o) => { C.resetLockAuthForTests(); storage.clear(); C.setLifecycleSigner(w.signer(who, o)); };
const signerOf = (w, who = A, o) => w.signer(who, o).signMessage;

// ---- 1. inspection is read-only ----
{ const w = world(); fresh(w);
  const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("inspect returns the pool address, token mint, creator, LP mint and liquidity status", r.ok && r.evidence.poolId === POOL && r.evidence.mint === MINT && r.evidence.creator === A.address && r.evidence.lpMint === LP && r.hasLiquidity === true && r.drained === false);
  t.ok("inspect is read-only: no wallet prompt, nothing recorded, no lock taken, nothing queued", w.prompts === 0 && w.record() === null && w.txSignCalls === 0 && C.getLockAuthView().waiting.length === 0);
  const again = await C.inspectPoolReadOnly(POOL, w.opts); t.ok("a repeat inspection is marked as cached (informational)", again.ok && again.cached === true);
  const before = w.fetches; const bad = await C.inspectPoolReadOnly("not-an-address!", w.opts);
  t.ok("a malformed address is refused locally without any request", !bad.ok && bad.reason === "bad_address" && w.fetches === before);
  w.pool = { ok: false, reason: "not_found" }; const nf = await C.inspectPoolReadOnly(id("Q"), w.opts);
  t.ok("an address that isn't a readable pool says so and registers nothing", !nf.ok && /isn't a pool BALNEX can verify|No pool was found/.test(nf.message) && w.record() === null);
  w.netDown = true; const down = await C.inspectPoolReadOnly(id("R"), w.opts);
  t.ok("network failure: clear message, nothing registered", !down.ok && down.reason === "unavailable" && /Nothing was registered/.test(down.message)); }
{ const w = world(); fresh(w); w.pool = drained(); const r = await C.inspectPoolReadOnly(POOL, w.opts);
  t.ok("a drained pool is shown as drained", r.ok && r.hasLiquidity === false && r.drained === true); }
{ const { LIMITS } = await import("../server/lifecycleLock.js"); const w = world({ ...LIMITS, inspect: { limit: 1, windowSec: 300, global: 100 } }); fresh(w);
  await C.inspectPoolReadOnly(POOL, w.opts); const r = await C.inspectPoolReadOnly(id("Q"), w.opts);
  t.ok("a rate limit is reported plainly", !r.ok && r.reason === "rate_limited" && /Wait about \d+ seconds/.test(r.message)); }

// ---- 2. registering: signed, then verified independently by the server ----
{ const w = world(); fresh(w); const launchKeys = () => [...storage.keys()].filter((k) => /launch/i.test(k) && !/lock/.test(k));
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("registering with one message signature succeeds and the SERVER records the pool", r.ok && r.state === "POOL_RUNNING" && w.prompts === 1 && w.state() === "POOL_RUNNING" && w.record().adopted === true && w.record().poolId === POOL && w.record().mint === MINT);
  t.ok("the wallet was asked for a MESSAGE only (never a transaction)", w.txSignCalls === 0);
  t.ok("no local launch record is created: the server lock is the single source of truth", launchKeys().length === 0 && C.getLockAuthView().waiting.length === 0);
  const again = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("registering again while the lock is held is refused with an explanation", !again.ok && again.reason === "locked" && /one active launch at a time/.test(again.message)); }
{ const w = world(); fresh(w, B); const r = await C.adoptExistingPool({ wallet: B.address, poolId: POOL, signMessage: signerOf(w, B) }, w.opts);
  t.ok("a wallet that isn't the pool's creator can't register it", !r.ok && r.reason === "not_pool_creator" && /Only the wallet that created/.test(r.message) && w.record() === null); }
{ const w = world(); fresh(w); const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w, A, { reject: true }) }, w.opts);
  t.ok("a declined signature registers nothing and says so", !r.ok && r.reason === "signature_declined" && /declined the signature/.test(r.message) && w.record() === null);
  t.ok("a declined registration is never queued or retried", C.getLockAuthView().waiting.length === 0 && w.prompts === 1); }
{ const w = world(); fresh(w); const insp = await C.inspectPoolReadOnly(POOL, w.opts); w.pool = drained(); // the pool is drained AFTER the (cached) preview
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("the preview can't authorise anything: the server re-reads the chain and refuses a drained pool", insp.hasLiquidity === true && !r.ok && r.reason === "pool_has_no_liquidity" && w.record() === null); }
{ const w = world(); fresh(w); w.pool = { ok: false, reason: "not_found" };
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("a pool the server can't verify at finalized is not registered", !r.ok && r.reason === "pool_not_verified" && w.record() === null); }
{ const w = world(); fresh(w); w.chain.pool = async () => { throw new Error("rpc down"); };
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("an unreadable chain fails closed: nothing registered", !r.ok && w.record() === null && /Nothing was registered/.test(r.message)); }
{ const w = world(); fresh(w); const { CHALLENGE_TTL_MS } = await import("../server/lifecycleLock.js");
  const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w, A, { onSign: async () => { w.now += CHALLENGE_TTL_MS + 1000; } }) }, w.opts);
  t.ok("a challenge that expired while the wallet was open registers nothing", !r.ok && r.reason === "challenge_invalid" && /expired or was already used/.test(r.message) && w.record() === null); }
{ const w = world(); fresh(w); w.netDown = true; const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: signerOf(w) }, w.opts);
  t.ok("network failure while registering: nothing registered, no prompt", !r.ok && r.reason === "unavailable" && w.prompts === 0 && w.record() === null); }
{ const w = world(); fresh(w); const r = await C.adoptExistingPool({ wallet: A.address, poolId: POOL, signMessage: undefined }, w.opts);
  t.ok("a wallet that can't sign messages can't register", !r.ok && r.reason === "wallet_cannot_sign" && w.record() === null);
  const bad = await C.adoptExistingPool({ wallet: A.address, poolId: "nope", signMessage: signerOf(w) }, w.opts); t.ok("a malformed address is refused before anything is signed", !bad.ok && bad.reason === "bad_request" && w.prompts === 0); }

// ---- 3. what the person sees ----
const harness = await loadHarness();
if (!harness) {
  console.log("SKIPPED (not passed): the render tests need react, react-dom and esbuild.");
  process.exit(process.env.BALNEX_REQUIRE_UI_TESTS === "1" ? 1 : 0);
}
const dev = await harness.bundle("devnet"), main = await harness.bundle("mainnet");
const text = (html) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const view = (props, mod = dev) => mod.renderToStaticMarkup(mod.createElement(mod.RegisterPoolView, { wallet: A.address, onOpen() {}, onClose() {}, onAddress() {}, onChoose() {}, onInspect() {}, onConfirmToggle() {}, onRegister() {}, ...props }));
const good = { ok: true, poolId: POOL, evidence: { poolId: POOL, mint: MINT, creator: A.address, lpMint: LP }, hasLiquidity: true, drained: false, cached: false, ageMs: 0 };
const choices = [{ poolId: POOL, label: "$BLX" }, { poolId: id("Q"), label: "$ZED" }];
{ const html = view({ open: false });
  t.ok("collapsed: just the 'Register Existing Pool' button, nothing inspected or shown", /Register Existing Pool/.test(html) && !/Pool address|Inspect pool|Creator/.test(text(html))); }
{ const html = view({ open: true, choices }), tx = text(html);
  t.ok("open: both one-tap known pools and manual entry are offered", /\$BLX/.test(tx) && /\$ZED/.test(tx) && /Pool address/.test(tx) && /Inspect pool/.test(tx) && /<input id="register-pool-address"/.test(html));
  t.ok("NOTHING is preselected: empty address, no selected choice, no result, no confirm button", /value=""/.test(html) && !/register-choice selected/.test(html) && !/aria-pressed="true"/.test(html) && !/Confirm and sign message/.test(tx) && !/Token mint/.test(tx));
  t.ok("'Inspect pool' is disabled until a valid address is entered", /<button[^>]*disabled=""[^>]*>Inspect pool/.test(html)); }
{ const html = view({ open: true, address: POOL, phase: "inspected", inspection: good, lock: { locked: false, state: "UNLOCKED" } }), tx = text(html);
  t.ok("a matching, funded pool shows address, token mint, creator, LP mint and liquidity status", tx.includes(POOL) && tx.includes(MINT) && tx.includes(A.address) && tx.includes(LP) && /Liquidity status\|Liquidity present/.test(tx) && /your connected wallet/.test(tx));
  t.ok("explicit confirmation is required: the register button is disabled until the box is ticked", /type="checkbox"/.test(html) && /<button[^>]*disabled=""[^>]*>Confirm and sign message/.test(html));
  t.ok("the person is told it is a message signature, not a transaction", /message signature/.test(tx) && /no transaction/i.test(tx));
  const ticked = view({ open: true, address: POOL, phase: "inspected", inspection: good, confirmed: true, lock: { locked: false, state: "UNLOCKED" } });
  t.ok("ticked: the register button is enabled", !/<button[^>]*disabled=""[^>]*>Confirm and sign message/.test(ticked) && /Confirm and sign message/.test(ticked)); }
{ const html = view({ open: true, address: POOL, phase: "inspected", inspection: { ...good, evidence: { ...good.evidence, creator: B.address } }, confirmed: true }), tx = text(html);
  t.ok("a pool created by another wallet is flagged and has no register button", /not your connected wallet/.test(tx) && /different wallet/.test(tx) && !/Confirm and sign message/.test(tx)); }
{ const tx = text(view({ open: true, address: POOL, phase: "inspected", inspection: { ...good, hasLiquidity: false, drained: true } }));
  t.ok("a drained pool is shown and can't be registered", /drained/i.test(tx) && /no liquidity/.test(tx) && !/Confirm and sign message/.test(tx)); }
{ const tx = text(view({ open: true, address: POOL, phase: "inspected", inspection: good, lock: { locked: true, state: "POOL_RUNNING" } }));
  t.ok("while the launch lock is held it says so and offers no register button", /already held/.test(tx) && !/Confirm and sign message/.test(tx)); }
{ const tx = text(view({ open: true, address: POOL, phase: "registering", inspection: good, confirmed: true }));
  t.ok("while registering it waits for Phantom and can't be closed or double-submitted", /Waiting for Phantom/.test(tx) && /<button[^>]*disabled=""[^>]*>Close/.test(view({ open: true, address: POOL, phase: "registering", inspection: good, confirmed: true })) && tx.length > 0); }
{ const tx = text(view({ open: true, address: POOL, phase: "inspected", inspection: good, confirmed: false, error: "You declined the signature request, so the launch lock wasn't updated." }));
  t.ok("a refusal or declined signature is shown as 'Not registered' with the reason", /Not registered/.test(tx) && /declined the signature/.test(tx)); }
{ const tx = text(view({ open: true, address: POOL, phase: "done", inspection: good, message: "registered" }));
  t.ok("success is shown and the register controls are gone", /Pool registered/.test(tx) && !/Confirm and sign message/.test(tx)); }

// ---- 4. on the Liquidity page ----
{ let fetched = 0; const realFetch = globalThis.fetch; globalThis.fetch = (...a) => { fetched += 1; return realFetch?.(...a); };
  globalThis.__ui = { wallet: { connected: true, publicKey: { toBase58: () => A.address }, signTransaction: async () => {}, signMessage: async () => new Uint8Array(64) }, connection: {} };
  const page = dev.renderToStaticMarkup(dev.createElement(dev.Liquidity, { walletTokens: { tokens: [], loading: false, error: "", warning: "", refresh() {} }, initialMint: "", onNavigate() {} }));
  globalThis.fetch = realFetch;
  t.ok("the Liquidity page shows 'Register Existing Pool' (Devnet, wallet connected)", /Register Existing Pool/.test(text(page)));
  t.ok("rendering the page inspects and registers NOTHING (no request, no result, no address)", fetched === 0 && !/Pool registered|Liquidity status|Creator/.test(text(page)));
  globalThis.__ui = { wallet: { connected: false, publicKey: null }, connection: {} };
  const off = dev.renderToStaticMarkup(dev.createElement(dev.Liquidity, { walletTokens: { tokens: [], loading: false, error: "", warning: "", refresh() {} }, initialMint: "", onNavigate() {} }));
  t.ok("no wallet connected: the button isn't shown", !/Register Existing Pool/.test(text(off)));
  globalThis.__ui = { wallet: { connected: true, publicKey: { toBase58: () => A.address }, signTransaction: async () => {} }, connection: {} };
  const mainPage = main.renderToStaticMarkup(main.createElement(main.Liquidity, { walletTokens: { tokens: [], loading: false, error: "", warning: "", refresh() {} }, initialMint: "", onNavigate() {} }));
  t.ok("Mainnet: no 'Register Existing Pool' and no leftover wrapper (Mainnet behaviour is unchanged)", !/Register Existing Pool/.test(text(mainPage)) && !/register-pool/.test(mainPage)); }

// ---- 5. source guards ----
{ const panel = fs.readFileSync("src/components/RegisterPoolPanel.jsx", "utf8"), page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
  const effects = [...panel.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[/g)].map((m) => m[1]).join("\n");
  t.ok("no effect inspects or registers anything (only taps do)", !/inspectPoolReadOnly|adoptExistingPool|inspect\(|register\(/.test(effects) && effects.length > 0);
  t.ok("the panel never touches transactions or local launch records", !/signTransaction|sendTransaction|startLaunch|markLiquidity|savePoolRecord|reportLock/.test(panel));
  t.ok("registering needs the confirmation to be ticked in code as well as in the UI", /if \(inFlight\.current \|\| !inspection\?\.ok \|\| !confirmed\) return;/.test(panel));
  t.ok("the Liquidity page change is one import, one wallet field and one block", (page.match(/^import RegisterPoolPanel /gm) || []).length === 1 && (page.match(/<RegisterPoolPanel /g) || []).length === 1 && (page.match(/\bsignMessage\b/g) || []).length === 3); }

process.exit(t.done("registerPool (MOCKED / static render)") ? 1 : 0);
