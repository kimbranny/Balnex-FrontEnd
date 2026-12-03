// Validates the build-time network settings. Pure: no imports, so it can be tested directly.
// Goals: a missing or mistyped setting can only ever land on Devnet (never silently on Mainnet), and a mistake is
// shown to the user instead of being ignored. The real protection against a wrong RPC is the genesis-hash check
// in network.js, which runs before every transaction; this only makes configuration mistakes visible.
export function checkConfig({ cluster: rawCluster, rpc: rawRpc } = {}) {
  const warnings = [];
  const wanted = typeof rawCluster === "string" ? rawCluster.trim() : "";
  let cluster = "devnet";
  if (wanted === "mainnet") cluster = "mainnet";
  else if (wanted !== "" && wanted !== "devnet") {
    warnings.push(`VITE_SOLANA_CLUSTER is "${wanted.slice(0, 24)}", which is not exactly "devnet" or "mainnet". BALNEX is running on Devnet.`);
  }

  let rpc = "";
  const candidate = typeof rawRpc === "string" ? rawRpc.trim() : "";
  if (candidate) {
    let url = null;
    try {
      url = new URL(candidate);
    } catch {
      url = null;
    }
    const local = url && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (url && (url.protocol === "https:" || (url.protocol === "http:" && local))) rpc = candidate;
    else warnings.push("VITE_SOLANA_RPC is not a valid https URL, so it was ignored and Solana's public endpoint is used instead.");
  }
  if (cluster === "mainnet" && !rpc) {
    warnings.push("No private RPC is configured for Mainnet. Solana's public Mainnet endpoint is heavily rate-limited, so balances, scans and transactions may fail or be slow.");
  }
  return { cluster, rpc, warnings };
}
