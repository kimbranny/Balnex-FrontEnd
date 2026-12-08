// Shared SOL balance state for one wallet on one network. Pure (no React, no web3 imports) so it runs in plain Node tests.
//
// Why shared: the Liquidity page, the Create page and the wallet menu each used to read the balance on their own
// (three requests and three websocket subscriptions against a rate-limited public RPC). One store per (network, wallet)
// does one read at a time and one subscription, however many components listen.
//
// States: "idle" (never read) -> "loading" -> "ok" | "error". On a failed read the last good value (if any) is KEPT and
// `error` is set; with no earlier good value, `lamports` stays null. null means UNKNOWN and callers must never treat
// it as enough SOL. Nothing here signs or sends anything, and a read just before signing is still done by the caller.

export function createBalanceStore({ read, watch = null, pollMs = 30000, setTimer = setInterval, clearTimer = clearInterval, describeError = (e) => String(e?.message || e) }) {
  let state = { lamports: null, status: "idle", error: "" };
  const listeners = new Set();
  let inflight = null;
  let seq = 0;
  let timer = null;
  let stopWatch = null;

  const set = (next) => {
    state = { ...state, ...next };
    for (const fn of [...listeners]) fn();
  };

  // One read at a time: callers that arrive while a read is running share it. Results of an older read can never
  // overwrite a newer one.
  function refresh() {
    if (inflight) return inflight;
    const mine = ++seq;
    set({ status: "loading" });
    inflight = (async () => {
      try {
        const lamports = await read();
        if (mine === seq) set({ lamports: Number(lamports), status: "ok", error: "" });
      } catch (err) {
        if (mine === seq) set({ status: "error", error: describeError(err) || "The balance couldn't be read." });
      } finally {
        inflight = null;
      }
      return state;
    })();
    return inflight;
  }

  function start() {
    refresh();
    timer = setTimer(refresh, pollMs);
    if (watch) {
      try {
        stopWatch = watch((lamports) => {
          seq += 1; // a pushed value is newer than any read still in flight
          set({ lamports: Number(lamports), status: "ok", error: "" });
        });
      } catch {
        stopWatch = null; // some endpoints don't allow websockets; polling still works
      }
    }
  }

  function stop() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (typeof stopWatch === "function") {
      try {
        stopWatch();
      } catch {
        // ignore
      }
    }
    stopWatch = null;
  }

  return {
    getState: () => state,
    refresh,
    // Starts reading when the first listener arrives and stops when the last one leaves.
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    listenerCount: () => listeners.size,
  };
}
