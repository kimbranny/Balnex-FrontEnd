import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createBalanceStore } from "./balanceStore";
import { friendlyError } from "./utils";

// Reads the connected wallet's real SOL balance from the configured RPC.
// One shared store per (RPC endpoint, wallet): every component that calls this hook uses the same reads and the same
// websocket subscription (see balanceStore.js). Re-checks every 30s as a fallback; `refresh` is the manual Retry.
const stores = new Map();
const EMPTY = { lamports: null, status: "idle", error: "" };
const noopSubscribe = () => () => {};

function storeFor(connection, publicKey) {
  const key = `${connection.rpcEndpoint || "rpc"}|${publicKey.toBase58()}`;
  let entry = stores.get(key);
  if (!entry) {
    entry = createBalanceStore({
      read: () => connection.getBalance(publicKey, "confirmed"),
      watch: (onLamports) => {
        const id = connection.onAccountChange(publicKey, (info) => onLamports(info.lamports), "confirmed");
        return () => connection.removeAccountChangeListener(id).catch(() => {});
      },
      describeError: friendlyError,
    });
    stores.set(key, entry);
  }
  return entry;
}

export function useSolBalance() {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const store = useMemo(() => (publicKey ? storeFor(connection, publicKey) : null), [connection, publicKey]);

  const state = useSyncExternalStore(store ? store.subscribe : noopSubscribe, store ? store.getState : () => EMPTY, () => EMPTY);
  const refresh = useCallback(() => (store ? store.refresh() : Promise.resolve(EMPTY)), [store]);

  return {
    lamports: state.lamports, // exact integer lamports; null = unknown (never treat as enough). Use this, not `sol`, for validation
    sol: state.lamports === null ? null : state.lamports / LAMPORTS_PER_SOL,
    loading: state.status === "loading",
    error: state.error,
    status: state.status,
    refresh,
  };
}
