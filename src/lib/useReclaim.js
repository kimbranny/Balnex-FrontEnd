import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { getActiveLaunch } from "./launch";
import { assertExpectedNetwork } from "./network";
import { loadPoolRecords } from "./pools";
import { classifyAll, planBatches, summarizeScan } from "./reclaim";
import { closeAccountsBatch, estimateCloseFees, readBalance, scanTokenAccounts, verifyClosed } from "./reclaimChain";
import { toolFailureInfo } from "./toolMessages";
import { describeError } from "./txRunner";
import { friendlyError } from "./utils";

const ACTION = "closing these accounts";

// Mints tied to a launch or pool this browser created for the wallet. Their (empty) token
// accounts are still closable, but start deselected so they are never closed by accident.
function protectedMintsFor(ownerKey) {
  const mints = new Set();
  const launch = getActiveLaunch(ownerKey);
  if (launch?.mint) mints.add(launch.mint);
  for (const record of loadPoolRecords()) {
    if (record.owner !== ownerKey) continue;
    if (record.mint) mints.add(record.mint);
    if (record.lpMint) mints.add(record.lpMint);
  }
  return mints;
}

// Reclaim SOL flow. phase: idle -> scanning -> scanned -> review -> running -> finished
export function useReclaim() {
  const { connection } = useConnection();
  const { publicKey, signTransaction } = useWallet();
  const ownerKey = publicKey ? publicKey.toBase58() : "";

  const [phase, setPhase] = useState("idle");
  const [scan, setScan] = useState(null); // { summary, warnings }
  const [scanError, setScanError] = useState("");
  const [selected, setSelected] = useState(() => new Set());
  const [review, setReview] = useState(null); // { loading, feeLamports, feeError }
  const [runs, setRuns] = useState([]); // one entry per transaction
  const [balances, setBalances] = useState(null); // { before, after }
  const busy = useRef(false); // blocks double clicks while anything is in flight

  // A different wallet (or a disconnect) invalidates everything shown.
  useEffect(() => {
    busy.current = false;
    setPhase("idle");
    setScan(null);
    setScanError("");
    setSelected(new Set());
    setReview(null);
    setRuns([]);
    setBalances(null);
  }, [ownerKey]);

  const runScan = useCallback(async () => {
    if (!publicKey || busy.current) return;
    busy.current = true;
    setPhase("scanning");
    setScanError("");
    setRuns([]);
    setBalances(null);
    setReview(null);
    try {
      const { entries, warnings } = await scanTokenAccounts(connection, publicKey);
      const classified = classifyAll(entries, { owner: ownerKey, protectedMints: protectedMintsFor(ownerKey) });
      const summary = summarizeScan(classified);
      setScan({ summary, warnings });
      setSelected(new Set(summary.defaultSelected));
      setPhase("scanned");
    } catch (err) {
      console.error("[BALNEX] reclaim scan failed", err);
      setScanError(friendlyError(err));
      setPhase("idle");
    } finally {
      busy.current = false;
    }
  }, [connection, publicKey, ownerKey]);

  const toggle = useCallback((address) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(address)) next.delete(address);
      else next.add(address);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelected(new Set((scan?.summary.eligible || []).map((a) => a.address)));
  }, [scan]);

  const selectNone = useCallback(() => setSelected(new Set()), []);

  const selectedAccounts = (scan?.summary.eligible || []).filter((a) => selected.has(a.address));

  // Price the exact transactions before the user is asked to confirm anything.
  const startReview = useCallback(async () => {
    if (!publicKey || busy.current || selectedAccounts.length === 0) return;
    busy.current = true;
    setPhase("review");
    setReview({ loading: true, feeLamports: null, feeError: "" });
    try {
      const { feeLamports } = await estimateCloseFees(connection, publicKey, planBatches(selectedAccounts));
      setReview({
        loading: false,
        feeLamports,
        feeError: feeLamports === null ? "The network couldn't price this transaction right now." : "",
      });
    } catch (err) {
      console.error("[BALNEX] reclaim fee estimate failed", err);
      setReview({ loading: false, feeLamports: null, feeError: friendlyError(err) });
    } finally {
      busy.current = false;
    }
  }, [connection, publicKey, selectedAccounts]);

  const backToResults = useCallback(() => {
    if (busy.current) return;
    setReview(null);
    setPhase("scanned");
  }, []);

  // Executes the given runs one transaction at a time. Stops at the first failure and never
  // retries on its own; the user decides what happens next.
  const execute = useCallback(
    async (initialRuns, indices) => {
      busy.current = true;
      setPhase("running");
      setRuns(initialRuns);
      const before = await readBalance(connection, publicKey).catch(() => null);
      setBalances((previous) => ({ before: previous?.before ?? before, after: null }));

      let working = initialRuns;
      const update = (index, patch) => {
        working = working.map((run, i) => (i === index ? { ...run, ...patch } : run));
        setRuns(working);
      };

      for (const index of indices) {
        update(index, { status: "running", stage: "preparing", failure: null });
        try {
          await assertExpectedNetwork(connection);
          const { signature } = await closeAccountsBatch({
            connection,
            owner: publicKey,
            accounts: working[index].accounts,
            signTransaction,
            onStage: (stage) => update(index, { stage }),
          });
          update(index, { status: "done", stage: "done", signature });
        } catch (err) {
          update(index, {
            status: "failed",
            stage: "failed",
            signature: err?.details?.signature ?? null,
            failure: { info: toolFailureInfo(err, ACTION), diag: describeError(err) },
          });
          break;
        }
      }

      const after = await readBalance(connection, publicKey).catch(() => null);
      setBalances((previous) => ({ before: previous?.before ?? before, after }));
      setPhase("finished");
      busy.current = false;
    },
    [connection, publicKey, signTransaction]
  );

  // Called only from the "Close accounts" button, after the user ticked the confirmation.
  const confirmClose = useCallback(() => {
    if (!publicKey || busy.current || selectedAccounts.length === 0) return;
    const initial = planBatches(selectedAccounts).map((accounts) => ({
      accounts,
      status: "pending",
      stage: "",
      signature: null,
      failure: null,
    }));
    execute(
      initial,
      initial.map((_, index) => index)
    );
  }, [publicKey, selectedAccounts, execute]);

  // User-initiated retry after a failure: re-checks the chain first, drops accounts that are
  // already closed, then runs what is left as fresh transactions.
  const retryRemaining = useCallback(async () => {
    if (!publicKey || busy.current) return;
    const done = runs.filter((run) => run.status === "done");
    const leftover = runs.filter((run) => run.status !== "done").flatMap((run) => run.accounts);
    if (leftover.length === 0) return;

    busy.current = true;
    let open;
    try {
      const { stillOpen } = await verifyClosed(
        connection,
        leftover.map((a) => a.address)
      );
      open = leftover.filter((a) => stillOpen.includes(a.address));
    } catch (err) {
      busy.current = false;
      setScanError(friendlyError(err));
      return;
    }
    busy.current = false;

    const fresh = planBatches(open).map((accounts) => ({
      accounts,
      status: "pending",
      stage: "",
      signature: null,
      failure: null,
    }));
    if (fresh.length === 0) {
      setRuns(done);
      setPhase("finished");
      return;
    }
    const all = [...done, ...fresh];
    execute(
      all,
      fresh.map((_, i) => done.length + i)
    );
  }, [publicKey, runs, connection, execute]);

  return {
    connected: Boolean(publicKey),
    phase,
    scan,
    scanError,
    selected,
    selectedAccounts,
    review,
    runs,
    balances,
    runScan,
    toggle,
    selectAll,
    selectNone,
    startReview,
    backToResults,
    confirmClose,
    retryRemaining,
  };
}
