// Loads Raydium's CPMM fee configurations (a read-only HTTP GET to Raydium's API, not an RPC call).
// Successful results are cached for the session. A timeout or network error gets ONE bounded retry
// of this GET only; nothing here touches a wallet or a transaction.
const cache = new Map(); // cluster -> configs

export const isTimeout = (err) => err?.code === "ECONNABORTED" || /timeout/i.test(err?.message || "");

export function describeFeeConfigError(err) {
  return isTimeout(err)
    ? "Raydium's API didn't respond in time (its fee-configuration service timed out). Nothing was submitted and your wallet wasn't asked to sign. Press Review again in a moment."
    : `Couldn't load Raydium's fee configuration (${err?.message || "network error"}). Nothing was submitted. Try again in a moment.`;
}

export async function loadFeeConfigs(raydium, cluster, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retryDelayMs = 1500 } = {}) {
  if (cache.has(cluster)) return structuredClone(cache.get(cluster));
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const configs = await raydium.api.getCpmmConfigs();
      if (Array.isArray(configs) && configs.length > 0) cache.set(cluster, structuredClone(configs));
      return configs;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await sleep(retryDelayMs);
    }
  }
  throw lastErr;
}

export const _clearFeeConfigCache = () => cache.clear();
