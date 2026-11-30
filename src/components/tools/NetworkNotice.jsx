import { CLUSTER } from "../../config";

// Always tells the user which Solana network the app is pointed at.
export default function NetworkNotice() {
  const isDevnet = CLUSTER === "devnet";
  return (
    <div className={isDevnet ? "notice" : "notice tool-notice-mainnet"}>
      <span className="notice-icon">{isDevnet ? "ⓘ" : "⚠"}</span>
      <div>
        <strong>Network: {isDevnet ? "Solana Devnet" : "Solana Mainnet"}</strong>
        <p>
          {isDevnet
            ? "You're on Devnet, the test network. SOL and tokens here have no real value."
            : "You're on Mainnet. Real funds are involved once these tools go live."}
        </p>
      </div>
    </div>
  );
}
