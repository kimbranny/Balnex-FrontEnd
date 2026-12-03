import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { friendlyError, loadLocalTokens } from "./utils";
import { scanWalletTokens } from "./walletScan";

const PROGRAMS = [
  { id: TOKEN_PROGRAM_ID.toBase58(), standard: "spl", label: "SPL Token", parsedProgram: "spl-token" },
  { id: TOKEN_2022_PROGRAM_ID.toBase58(), standard: "token-2022", label: "Token-2022", parsedProgram: "spl-token-2022" },
];

// Loads every token the connected wallet holds, from both token programs, plus each mint's authorities, so the UI
// can manage and revoke them. Partial failures keep what could be read and report the rest in `warning`.
export function useWalletTokens() {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [tokens, setTokens] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const requestRef = useRef(0); // a newer refresh (or a disconnect) makes older responses stale

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    if (!publicKey) {
      setTokens([]);
      setError("");
      setWarning("");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError("");

    try {
      const scan = await scanWalletTokens(connection, publicKey.toBase58(), { programs: PROGRAMS, toKey: (v) => new PublicKey(v) });
      if (request !== requestRef.current) return; // wallet changed or disconnected while scanning
      if (scan.fatal) {
        setError(`Couldn't load your tokens. ${scan.issues.join(" ")}`);
        setWarning("");
        return;
      }
      // Names/symbols come only from tokens this browser created itself, for display. They are never proof of identity.
      const local = loadLocalTokens();
      setTokens(scan.tokens.map((token) => ({ ...token, name: local[token.mint]?.name || "", symbol: local[token.mint]?.symbol || "" })));
      setWarning(scan.issues.join(" "));
    } catch (err) {
      if (request !== requestRef.current) return;
      console.error("Failed to load wallet tokens:", err);
      setError(friendlyError(err));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [connection, publicKey]);

  useEffect(() => {
    refresh();
    return () => {
      requestRef.current += 1; // unmount: ignore any response still in flight
    };
  }, [refresh]);

  return { tokens, loading, error, warning, refresh };
}
