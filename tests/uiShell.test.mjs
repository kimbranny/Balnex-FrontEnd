// Source-level guards for the Stage A visual shell (design tokens, sidebar/drawer, disabled states). No browser here; the
// layout itself was checked separately in a headless-Chromium harness that uses this exact stylesheet.
import fs from "node:fs";
import { makeRunner } from "./load.mjs";
const t = makeRunner();
const css = fs.readFileSync("src/index.css", "utf8");
const app = fs.readFileSync("src/App.jsx", "utf8");
for (const v of ["--bg: #090a12", "--bg-2: #111322", "--card: #15172a", "--elevated: #1b1d35", "--accent: #8175ff", "--accent-2: #5147b8", "--text: #f1f1f7", "--text-muted: #999bb0"]) t.ok(`design token ${v}`, css.includes(v));
t.ok("old magenta palette is gone from the stylesheet", !/c026d3|e879f9|192, 38, 211/i.test(css));
t.ok("primary buttons use dark ink on the violet fill (contrast), not white", /--accent-ink: #0b0c1a/.test(css) && /\.primary \{[^}]*color: var\(--accent-ink\)/.test(css));
t.ok("a disabled primary button looks disabled (dashed, flat, muted), never just faded", /\.primary:disabled \{[^}]*box-shadow: none[^}]*border: 1px dashed/.test(css));
t.ok("desktop: persistent sidebar and hidden menu toggle at >= 960px", /@media \(min-width: 960px\)[\s\S]*?\.menu-toggle[\s\S]*?display: none[\s\S]*?\.nav-links \{[^}]*visibility: visible/.test(css));
t.ok("mobile: the menu is an off-canvas drawer that is hidden (not focusable) until opened", /\.nav-links \{[\s\S]*?visibility: hidden[\s\S]*?\.nav-links\.open \{\s*transform: none;\s*visibility: visible/.test(css));
t.ok("selected tab is a pill with an accent indicator", /\.nav-item \{[^}]*border-radius: var\(--r-pill\)/.test(css) && /\.nav-item\.selected::after/.test(css));
t.ok("navigation still renders every item with its own handler (nothing removed)", /NAVIGATION\.map\(\(item\) => \(\s*<button[\s\S]*?onClick=\{\(\) => navigate\(item\.id\)\}/.test(app) && /<ToolsMenuGroup route=\{route\} onNavigate=\{navigate\} \/>/.test(app));
t.ok("the drawer still closes via backdrop and Escape (handlers untouched)", /setMenuOpen\(false\)/.test(app) && /event\.key === "Escape"/.test(app));
t.ok("no horizontal overflow guards: wrapped long values, wrapped pre", /overflow-wrap: anywhere/.test(css) && /white-space: pre-wrap/.test(css));
t.ok("no hard minimum page width (a 320px min-width clipped the header on narrower screens)", !/body \{[^}]*min-width\s*:/.test(css) && !/html \{[^}]*min-width\s*:/.test(css));
t.ok("narrow-phone rules exist: header, wallet button and review rows shrink instead of overflowing", /@media \(max-width: 359px\)[\s\S]*?\.navbar \{ padding: 0 10px/.test(css) && /\.wallet > span:last-child \{[^}]*text-overflow: ellipsis/.test(css) && /\.review-row > \* \{ min-width: 0; \}/.test(css));
process.exit(t.done("uiShell") ? 1 : 0);
