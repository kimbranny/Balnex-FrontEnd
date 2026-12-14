// Renders the REAL React components to static HTML in plain Node, with the Solana/wallet libraries replaced by
// stubs. Needs react, react-dom and esbuild, which this repository's install can't provide offline here, so the
// harness looks for them in a few known locations and reports "unavailable" (tests SKIP, never pass) if absent.
// What this can show: what the components RENDER for given props/state on first render. What it cannot:
// effects, clicks, real wallet/RPC behaviour, or anything after the first render. Not live evidence.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

// BALNEX_TOOLS_DIR, when set, is the ONLY place searched (so a skip can be reproduced on purpose).
const ROOTS = process.env.BALNEX_TOOLS_DIR ? [process.env.BALNEX_TOOLS_DIR] : ["/opt/npm-tools/node_modules", path.resolve("node_modules")];
const find = (name) => ROOTS.map((r) => path.join(r, name)).find((p) => fs.existsSync(path.join(p, "package.json")));

export async function loadHarness() {
  const esbuildDir = find("esbuild"), react = find("react"), reactDom = find("react-dom");
  if (!esbuildDir || !react || !reactDom) return null;
  const esbuild = createRequire(path.join(esbuildDir, "x.js"))(esbuildDir);
  const stub = (code) => ({ contents: code, loader: "js" });
  // Named imports from the stubbed packages, collected from the sources so each stub exports exactly those names.
  const wanted = new Map();
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) scan(f);
      else if (/\.jsx?$/.test(e.name)) {
        const src = fs.readFileSync(f, "utf8");
        for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"((?:@solana|@raydium-io|@wallet-standard)[^"]*|bn\.js|bs58)"/g)) {
          const set = wanted.get(m[2]) || new Set();
          m[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean).forEach((n) => set.add(n));
          wanted.set(m[2], set);
        }
      }
    }
  };
  scan(path.resolve("src"));
  const stubFor = (pkg) => `function mk(){const f=function(){};return new Proxy(f,{get:(t,k)=>k==="toBase58"?()=>"stub":k===Symbol.toPrimitive?()=>"stub":k==="then"||k==="__esModule"?undefined:mk(),apply:()=>mk(),construct:()=>mk()})}module.exports={__esModule:true,default:mk(),${[...(wanted.get(pkg) || [])].map((n) => `${n}:mk()`).join(",")}};`;
  const walletStub = `module.exports={useWallet:()=>globalThis.__ui.wallet,useConnection:()=>({connection:globalThis.__ui.connection||{}}),WalletProvider:({children})=>children,ConnectionProvider:({children})=>children};`;
  const plugin = {
    name: "balnex-stubs",
    setup(build) {
      build.onResolve({ filter: /^@solana\/wallet-adapter-react$/ }, () => ({ path: "wallet-react", namespace: "stub" }));
      build.onResolve({ filter: /^(@solana|@raydium-io|@wallet-standard|bn\.js|buffer|bs58)(\/|$)/ }, (a) => ({ path: a.path, namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, (a) => stub(a.path === "wallet-react" ? walletStub : stubFor(a.path)));
    },
  };
  const cache = new Map();
  async function bundle(cluster) {
    if (cache.has(cluster)) return cache.get(cluster);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "balnex-ui-"));
    const entry = path.join(dir, "entry.jsx");
    const abs = (p) => JSON.stringify(path.resolve(p));
    fs.writeFileSync(entry, `export { default as Manage } from ${abs("src/pages/Manage.jsx")};
export { default as Liquidity } from ${abs("src/pages/Liquidity.jsx")};
export { default as NetworkBanner } from ${abs("src/components/NetworkBanner.jsx")};
export { default as PoolPanel } from ${abs("src/components/PoolPanel.jsx")};
export { default as RegisterPoolPanel, RegisterPoolView } from ${abs("src/components/RegisterPoolPanel.jsx")};
export { createElement } from "react";
export { renderToStaticMarkup } from "react-dom/server";`);
    const out = path.join(dir, "bundle.mjs");
    await esbuild.build({
      entryPoints: [entry], outfile: out, bundle: true, format: "esm", platform: "node", logLevel: "silent",
      loader: { ".js": "jsx", ".jsx": "jsx", ".css": "empty", ".svg": "dataurl", ".png": "dataurl" }, jsx: "automatic",
      alias: { react: react, "react-dom": reactDom },
      define: { "import.meta.env": JSON.stringify({ VITE_SOLANA_CLUSTER: cluster }) },
      plugins: [plugin],
      banner: { js: "import { createRequire as __cr } from \"node:module\"; const require = __cr(import.meta.url);" },
    });
    const mod = await import(pathToFileURL(out).href);
    cache.set(cluster, mod);
    return mod;
  }
  return { bundle };
}
