// Validates the configured RPC endpoint. Pure logic (no import.meta) so it can be unit-tested.
// The endpoint URL is never returned in messages or labels: only a host-based label, because
// provider URLs usually carry the API key in the path or query.
export const GENESIS = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

const MESSAGES = {
  missing:
    "No RPC endpoint is configured for this deployment (VITE_SOLANA_RPC is missing or empty), so BALNEX would use Solana's public shared endpoint, which rate-limits quickly. Pool creation is paused until the variable is set for this Vercel project and environment and the site is redeployed.",
  invalid:
    "VITE_SOLANA_RPC is set but isn't a valid https:// URL (check for spaces, a missing https://, or a partial paste). Pool creation is paused until it is fixed and the site is redeployed.",
  cluster_mismatch:
    "VITE_SOLANA_RPC points at a different network than this deployment's cluster (a Mainnet endpoint on Devnet, or the reverse). Pool creation is paused so nothing is read from or sent to the wrong network.",
};

// state: ok | public_allowed | missing | invalid | cluster_mismatch
export function evaluateRpcConfig({ raw, cluster, publicUrl, allowPublic = false }) {
  const value = String(raw ?? "").trim();
  const fallback = { endpoint: publicUrl, label: "public shared endpoint" };
  if (!value) {
    return allowPublic
      ? { ...fallback, state: "public_allowed", ready: true, message: "Using Solana's public shared endpoint (explicitly allowed). Expect rate limits." }
      : { ...fallback, state: "missing", ready: false, message: MESSAGES.missing };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ...fallback, state: "invalid", ready: false, message: MESSAGES.invalid };
  }
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return { ...fallback, state: "invalid", ready: false, message: MESSAGES.invalid };
  }
  const host = url.hostname.toLowerCase();
  const wrong = cluster === "devnet" ? /mainnet/.test(host) : /devnet|testnet/.test(host);
  if (wrong) return { ...fallback, state: "cluster_mismatch", ready: false, message: MESSAGES.cluster_mismatch };
  const isPublic = host === "api.devnet.solana.com" || host === "api.mainnet-beta.solana.com";
  return {
    endpoint: value,
    label: `${host} (${isPublic ? "public shared endpoint" : "custom endpoint"})`,
    state: "ok",
    ready: true,
    message: "",
  };
}

// One genesis-hash request per session confirms the endpoint really is the expected network.
let genesisCheck = null;
export function checkGenesis(connection, cluster) {
  if (!genesisCheck) {
    genesisCheck = (async () => {
      try {
        const hash = await connection.getGenesisHash();
        if (hash === GENESIS[cluster]) return { ok: true };
        const other = Object.entries(GENESIS).find(([, h]) => h === hash)?.[0];
        return {
          ok: false,
          kind: "wrong_network",
          message: other
            ? `This RPC endpoint is on ${other}, but BALNEX is configured for ${cluster}.`
            : "This RPC endpoint reports an unknown network.",
        };
      } catch (err) {
        genesisCheck = null; // allow another attempt later; transient failures aren't cached
        return { ok: false, kind: "unreachable", message: `The RPC endpoint couldn't be reached: ${err?.message || err}` };
      }
    })();
  }
  return genesisCheck;
}
