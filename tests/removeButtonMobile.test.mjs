// MOCKED / layout simulation (no wallet, RPC or transaction; static markup of the REAL PoolPanel + the REAL index.css in a headless
// Chromium at a phone size). Issue: on a phone the red Remove Liquidity button opened the Vercel Toolbar. The real Vercel Toolbar
// can't be reproduced here: a stand-in overlay is placed at the right screen edge, where the toolbar's floating button sits, and the
// test shows the red button is NOT under it, is a full 44px target, and is top-most at its own centre. Removal itself stays enabled.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { makeRunner } from "./load.mjs";
import { loadHarness } from "./ui/harness.mjs";
const t = makeRunner();
const card = fs.readFileSync("src/components/PoolPanel.jsx", "utf8");
const page = fs.readFileSync("src/pages/Liquidity.jsx", "utf8");
const css = fs.readFileSync("src/index.css", "utf8");

// ---- source-level: removal is still enabled and still goes through the existing confirmation ----
t.ok("the button is still wired to the confirmation, disabled only when nothing is withdrawable", /onClick=\{\(\) => setConfirming\(true\)\}/.test(card) && /disabled=\{!canWithdraw\}/.test(card));
t.ok("the confirmation scrolls into view so the tap visibly does something on a phone", /scrollIntoView/.test(card) && /ref=\{confirmRef\}/.test(card));
t.ok("the CSS keeps the button clear of the right screen edge on phones, with a 44px target and touch-action", /@media \(max-width: 640px\)[\s\S]*?\.remove-circle \{ margin-left: 0; width: 44px; height: 44px; \}/.test(css) && /touch-action: manipulation/.test(css));
t.ok("choosing removal on a pool that isn't verified shows a reason and Back/Recheck instead of silently doing nothing", /data-testid="remove-not-ready"/.test(page) && /: managingRecord \? \(/.test(page) && /Recheck/.test(page));
t.ok("the verified-pool removal screen is unchanged", /managingRecord && managingVerified\?\.status === "verified" \? \(\s*<RemoveLiquidity/.test(page));

// ---- real layout in a phone-sized browser ----
let chromium = null;
try { chromium = createRequire("/opt/npm-tools/node_modules/x.js")("playwright").chromium; } catch { try { chromium = createRequire(process.cwd() + "/package.json")("playwright").chromium; } catch { /* no browser tooling */ } }
const harness = await loadHarness();
if (!chromium || !harness) {
  console.log("note: browser layout checks not run here (no headless Chromium / render tools); the source-level checks above did run.");
  t.done("removeButtonMobile (layout checks not run)");
} else {
  const mod = await harness.bundle("devnet");
  const record = { poolId: "P".repeat(44), mint: "M".repeat(44), symbol: "TKN", owner: "O".repeat(44), signature: "s".repeat(88), tokenDeposited: "1", solDeposited: "1" };
  const verified = { status: "verified", lpRaw: 13416407864898n, lpWithdrawableRaw: 13416407864898n, lpOtherRaw: 0n, lpSupply: 13416407864898n, lpDecimals: 9, txStatus: "finalized", tokenSymbol: "TKN" };
  let html;
  globalThis.__ui = { wallet: { connected: false, publicKey: null }, connection: {} };
  try { html = mod.renderToStaticMarkup(mod.createElement(mod.PoolPanel, { record, verified, onAdd() {}, onRemove() {}, onForget() {}, onRecheck() {} })); } catch (e) { html = null; console.log("note: PoolPanel render failed in the harness:", String(e).slice(0, 120)); }
  if (!html) t.done("removeButtonMobile (layout checks not run)");
  else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "balnex-mobile-"));
    const file = path.join(dir, "p.html");
    // The fonts @import is removed (no network); everything else is the app's own stylesheet.
    fs.writeFileSync(file, `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css.replace(/@import url\([^)]*\);?/g, "")}</style></head><body><div id="root"><main class="liquidity-theme" style="padding:16px">${html}</main></div></body></html>`);
    const browser = await chromium.launch();
    const probe = async (width, height) => {
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
      await page.goto("file://" + file);
      // Stand-in for a floating overlay pinned to the right edge at mid-screen (like the Vercel Toolbar's button).
      const res = await page.evaluate(() => {
        const btn = document.querySelector(".remove-circle");
        const r = btn.getBoundingClientRect();
        const ov = document.createElement("div");
        ov.style.cssText = `position:fixed;right:0;top:${Math.max(0, r.top - 20)}px;width:56px;height:56px;z-index:2147483647;background:rgba(0,0,0,.3)`;
        document.body.appendChild(ov);
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const o = ov.getBoundingClientRect();
        return { w: r.width, h: r.height, right: r.right, vw: window.innerWidth, overlayLeft: o.left, hit: top === btn || btn.contains(top), disabled: btn.disabled, overflow: document.documentElement.scrollWidth > window.innerWidth };
      });
      await page.close();
      return res;
    };
    for (const [w, h] of [[360, 740], [390, 844], [412, 915]]) {
      const r = await probe(w, h);
      t.ok(`${w}px phone: the red button is a ${Math.round(r.w)}x${Math.round(r.h)} target (>=44) and enabled`, r.w >= 44 && r.h >= 44 && !r.disabled);
      t.ok(`${w}px phone: the button is clear of an overlay pinned to the right edge (button right ${Math.round(r.right)} < overlay left ${Math.round(r.overlayLeft)})`, r.right < r.overlayLeft);
      t.ok(`${w}px phone: the button is top-most at its centre (nothing covers it) and the page doesn't scroll sideways`, r.hit && !r.overflow);
    }
    const desk = await (async () => { const p = await browser.newPage({ viewport: { width: 1200, height: 800 } }); await p.goto("file://" + file); const r = await p.evaluate(() => { const b = document.querySelector(".remove-circle").getBoundingClientRect(); return { w: b.width, h: b.height }; }); await p.close(); return r; })();
    t.ok("desktop: unchanged 38px circle", Math.round(desk.w) === 38 && Math.round(desk.h) === 38);
    await browser.close();
    t.done("removeButtonMobile (layout simulation; NOT the real Vercel Toolbar)");
  }
}
