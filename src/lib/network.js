// Cluster safety: confirms the configured RPC endpoint is really on the cluster BALNEX is set to
// (CLUSTER in ../config), by comparing the RPC's genesis hash with the cluster's known one.
//
// What this can and can't see:
//   - It checks the RPC endpoint only. The wallet adapter does not expose which network Phantom
//     itself is set to, so BALNEX cannot detect a Phantom-side mismatch.
//   - Only a confirmed, different genesis hash counts as a mismatch. A timeout, an RPC error or a
//     malformed reply is "unknown": it never blocks anything and is never reported as a mismatch.
import { CLUSTER } from "../config";
import { StageError } from "./txRunner";

// Solana genesis hashes (public chain constants).
export const GENESIS_HASHES = {
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
};

const LABELS = { mainnet: "Solana Mainnet", devnet: "Solana Devnet", testnet: "Solana Testnet" };

export const clusterLabel = (cluster = CLUSTER) => LABELS[cluster] || String(cluster);

export function clusterFromGenesis(hash) {
  return Object.keys(GENESIS_HASHES).find((name) => GENESIS_HASHES[name] === hash) || null;
}

export const PHANTOM_NOTE =
  "BALNEX can only check the RPC endpoint. It can't read which cluster Phantom is set to, so also check Phantom's own setting.";

const short = (hash) => `${hash.slice(0, 6)}…${hash.slice(-4)}`;

// status: "ok" | "mismatch" | "unknown"
//   ok        genesis hash matches the expected cluster
//   mismatch  genesis hash was read and is different (detected = cluster name, or null if unrecognised)
//   unknown   couldn't tell (reason: "timeout" | "rpc_error" | "bad_response" | "no_expected_hash")
export async function checkNetwork(connection, { expected = CLUSTER, timeoutMs = 8000 } = {}) {
  const expectedHash = GENESIS_HASHES[expected];
  const base = { expected, expectedLabel: clusterLabel(expected) };
  if (!expectedHash) {
    return { ...base, status: "unknown", reason: "no_expected_hash", message: `No known genesis hash for "${expected}", so the cluster can't be checked.` };
  }

  let timer;
  let hash;
  try {
    hash = await Promise.race([
      Promise.resolve().then(() => connection.getGenesisHash()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { isTimeout: true })), timeoutMs);
      }),
    ]);
  } catch (err) {
    const timedOut = err?.isTimeout === true;
    return {
      ...base,
      status: "unknown",
      reason: timedOut ? "timeout" : "rpc_error",
      message: timedOut
        ? "The RPC endpoint didn't answer in time, so its cluster couldn't be checked. This is not treated as a mismatch."
        : "The RPC endpoint couldn't be reached to check its cluster. This is not treated as a mismatch.",
    };
  } finally {
    clearTimeout(timer);
  }

  if (typeof hash !== "string" || hash.length < 32) {
    return { ...base, status: "unknown", reason: "bad_response", message: "The RPC endpoint returned an unexpected reply, so its cluster couldn't be checked." };
  }

  if (hash === expectedHash) return { ...base, status: "ok", detected: expected, genesisHash: hash };

  const detected = clusterFromGenesis(hash);
  return {
    ...base,
    status: "mismatch",
    detected,
    genesisHash: hash,
    message: `This RPC endpoint is on ${detected ? clusterLabel(detected) : `a different cluster (${short(hash)})`}, but BALNEX is set to ${clusterLabel(expected)}. Transactions are blocked until they match. Check VITE_SOLANA_RPC and VITE_SOLANA_CLUSTER.`,
  };
}

// Fresh check immediately before a transaction is built or signed. On Devnet it throws only on a confirmed
// mismatch ("unknown" lets the action continue; the transaction's own checks still apply). On Mainnet, where the
// funds are real, "unknown" also stops the action: it fails closed rather than guessing. Pass
// { strictUnknown: false } to override.
export async function assertExpectedNetwork(connection, options = {}) {
  const result = await checkNetwork(connection, options);
  const strict = options.strictUnknown ?? (result.expected === "mainnet");
  if (result.status === "unknown" && strict) {
    throw new StageError("prepare", `BALNEX couldn't confirm that this RPC endpoint is on ${result.expectedLabel}, and real funds are involved, so nothing was sent. Check your connection and try again.`, {
      submitted: false,
      networkUnverified: true,
      expected: result.expected,
    });
  }
  if (result.status === "mismatch") {
    throw new StageError("prepare", `${result.message} Nothing was sent.`, {
      submitted: false,
      networkMismatch: true,
      expected: result.expected,
      detected: result.detected,
    });
  }
  return result;
}
