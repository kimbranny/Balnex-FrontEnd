// Central RPC request control. Installed once as the `fetch` of the app's single Connection
// (see main.jsx), so EVERY component shares it.
//
// What it does (and does not do):
//  - caps concurrent HTTP requests (bursts from many cards/effects no longer hit the provider at once)
//  - coalesces identical in-flight READ requests into one HTTP call
//  - retries HTTP 429 / 502 / 503 / 504 / network errors a bounded number of times with exponential
//    backoff + jitter, honouring Retry-After
//  - NEVER retries or coalesces anything that sends a transaction (sendTransaction etc.): a
//    submission is made at most once per call
//  - never retries forever: after `maxRetries` the last response is returned unchanged, so callers
//    see the real error (e.g. the provider's own 429 text)
export const rpcStats = { requests: 0, retries: 0, coalesced: 0, rateLimited: 0, failed: 0 };

// Per-operation request tracing. `startRpcTrace()` counts every real HTTP request made until
// `stop()`, per JSON-RPC method (evidence for "how many requests did this action cost?").
const traces = new Set();
export function startRpcTrace() {
  const t = { requests: 0, retries: 0, rateLimited: 0, coalesced: 0, byMethod: {}, rateLimitedByMethod: {}, retryAfterMs: null };
  traces.add(t);
  return {
    snapshot: () => ({ ...t, byMethod: { ...t.byMethod }, rateLimitedByMethod: { ...t.rateLimitedByMethod } }),
    stop() {
      traces.delete(t);
      return { ...t, byMethod: { ...t.byMethod }, rateLimitedByMethod: { ...t.rateLimitedByMethod } };
    },
  };
}
const forTraces = (fn) => traces.forEach(fn);

// Host-only label for display: never includes the path or query, where API keys usually live.
export function describeEndpoint(url) {
  try {
    const host = new URL(url).host;
    return host === "api.devnet.solana.com" || host === "api.mainnet-beta.solana.com"
      ? `${host} (public shared endpoint)`
      : `${host} (custom endpoint)`;
  } catch {
    return "unknown";
  }
}

const NO_RETRY_METHODS = new Set(["sendTransaction", "sendRawTransaction"]);
const RETRY_STATUS = new Set([429, 502, 503, 504]);

function methodsOf(body) {
  try {
    const parsed = JSON.parse(body);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => r?.method).filter(Boolean);
  } catch {
    return [];
  }
}

export function parseRetryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

export function createRpcFetch({
  baseFetch = (...args) => globalThis.fetch(...args),
  maxConcurrent = 4,
  maxRetries = 3,
  baseDelayMs = 600,
  maxDelayMs = 10000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  stats = rpcStats,
} = {}) {
  let active = 0;
  const waiting = [];
  const inflight = new Map();

  async function acquire() {
    if (active < maxConcurrent) {
      active += 1;
      return;
    }
    await new Promise((resolve) => waiting.push(resolve));
  }
  function release() {
    const next = waiting.shift();
    if (next) next(); // hand the slot straight over
    else active -= 1;
  }

  async function attempt(url, init, retryable, methods) {
    let last = null;
    for (let n = 0; n <= maxRetries; n += 1) {
      await acquire();
      let res = null;
      let netErr = null;
      try {
        stats.requests += 1;
        forTraces((t) => {
          t.requests += 1;
          methods.forEach((m) => (t.byMethod[m] = (t.byMethod[m] || 0) + 1));
        });
        res = await baseFetch(url, init);
      } catch (err) {
        netErr = err;
      } finally {
        release();
      }
      if (res && !RETRY_STATUS.has(res.status)) {
        return { status: res.status, statusText: res.statusText, headers: [...res.headers.entries()], text: await res.text() };
      }
      if (res?.status === 429) {
        stats.rateLimited += 1;
        forTraces((t) => {
          t.rateLimited += 1;
          methods.forEach((m) => (t.rateLimitedByMethod[m] = (t.rateLimitedByMethod[m] || 0) + 1));
        });
      }
      if (res) last = { status: res.status, statusText: res.statusText, headers: [...res.headers.entries()], text: await res.text(), retryAfter: res.headers.get("retry-after") };
      if (!retryable || n === maxRetries) {
        if (res) return last;
        stats.failed += 1;
        throw netErr;
      }
      stats.retries += 1;
      const hinted = parseRetryAfterMs(last?.retryAfter);
      forTraces((t) => {
        t.retries += 1;
        if (hinted != null) t.retryAfterMs = hinted;
      });
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** n) * (0.5 + random() * 0.5); // jitter
      await sleep(Math.min(maxDelayMs, hinted ?? backoff));
    }
    return last;
  }

  return async function rpcFetch(url, init = {}) {
    const body = typeof init.body === "string" ? init.body : "";
    const methods = methodsOf(body);
    const isWrite = methods.some((m) => NO_RETRY_METHODS.has(m));
    const retryable = !isWrite && methods.length > 0;

    let promise;
    if (isWrite || !body) {
      promise = attempt(url, init, retryable, methods);
    } else {
      const key = `${url}\n${body}`;
      promise = inflight.get(key);
      if (promise) {
        stats.coalesced += 1;
        forTraces((t) => (t.coalesced += 1));
      }
      else {
        promise = attempt(url, init, retryable, methods).finally(() => inflight.delete(key));
        inflight.set(key, promise);
      }
    }
    const out = await promise;
    return new Response(out.text, { status: out.status, statusText: out.statusText, headers: out.headers });
  };
}

// "rate_limit" | "unavailable" | "other": used to keep RPC problems apart from wallet problems.
export function classifyRpcError(err) {
  const text = `${err?.message || ""} ${err?.error?.message || ""}`.toLowerCase();
  if (/429|too many requests|rate limit|rate-limit/.test(text)) return "rate_limit";
  if (/failed to fetch|networkerror|503|502|504|timeout|econn/.test(text)) return "unavailable";
  return "other";
}
