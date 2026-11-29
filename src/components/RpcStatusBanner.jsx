import { useConnection } from "@solana/wallet-adapter-react";
import { useEffect, useState } from "react";
import { CLUSTER, RPC_CONFIG } from "../config";
import { checkGenesis } from "../lib/rpcConfig";

// Shows a clear configuration error when the RPC endpoint is missing, invalid, on the wrong
// network, or unreachable. Costs at most ONE getGenesisHash request per session, and only when
// the configuration itself looks usable. Never prints the endpoint URL (it may contain a key).
export default function RpcStatusBanner() {
  const { connection } = useConnection();
  const [probe, setProbe] = useState(null);

  useEffect(() => {
    if (!RPC_CONFIG.ready) return undefined;
    let live = true;
    checkGenesis(connection, CLUSTER).then((r) => live && setProbe(r));
    return () => {
      live = false;
    };
  }, [connection]);

  let text = "";
  let title = "RPC configuration problem";
  if (!RPC_CONFIG.ready) text = RPC_CONFIG.message;
  else if (probe && !probe.ok) {
    title = probe.kind === "wrong_network" ? "Wrong network" : "RPC endpoint unavailable";
    text = probe.message;
  } else if (RPC_CONFIG.state === "public_allowed") {
    title = "Using the public RPC";
    text = RPC_CONFIG.message;
  }
  if (!text) return null;
  return (
    <div className="notice notice-error" role="alert" style={{ margin: "12px auto", maxWidth: 960 }}>
      <span className="notice-icon">⚠</span>
      <div>
        <strong>{title}</strong>
        <p>{text}</p>
        <small className="helper">RPC: {RPC_CONFIG.label}</small>
      </div>
    </div>
  );
}
