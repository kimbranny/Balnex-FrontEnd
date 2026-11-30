import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { checkNetwork } from "./network";

// Checks the configured RPC endpoint's cluster on load (and whenever the connection changes).
// Informational only: transactions run their own fresh check (assertExpectedNetwork).
export function useNetworkCheck() {
  const { connection } = useConnection();
  const [state, setState] = useState({ status: "checking" });
  const token = useRef(0);

  const run = useCallback(async () => {
    const mine = ++token.current;
    setState({ status: "checking" });
    const result = await checkNetwork(connection);
    if (token.current === mine) setState(result);
  }, [connection]);

  useEffect(() => {
    run();
    return () => {
      token.current += 1;
    };
  }, [run]);

  return { state, recheck: run };
}
