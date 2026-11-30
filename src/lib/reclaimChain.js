// Reclaim SOL: the on-chain side. Scans the wallet's token accounts, builds close-account
// transactions and verifies the result. Decision logic lives in ./reclaim.js (pure, tested).
//
// Safety properties:
//  - Read-only until the wallet signs. Nothing is ever sent automatically.
//  - Each close transaction is built fresh (fresh blockhash), inspected, simulated, then
//    signed by the wallet with ONE request. Failures are never retried silently.
//  - Success is only reported after the accounts are confirmed to no longer exist.
import { PublicKey, Transaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, createCloseAccountInstruction } from "@solana/spl-token";
import { StageError, inspectTransaction, signSendConfirm, simulateWithCost } from "./txRunner";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toEntries(response) {
  return response.value.map(({ pubkey, account }) => ({
    address: pubkey.toBase58(),
    programId: account.owner.toBase58(),
    lamports: account.lamports,
    // `data` is raw bytes (not parsed JSON) if the RPC couldn't parse it; `info` is then
    // undefined and the account is reported as unreadable, never closed.
    info: account.data?.parsed?.info,
  }));
}

// Reads every token account owned by `owner` from both token programs.
// Returns { entries, warnings }. A failure to read Token-2022 is reported as a warning
// (the scan is then explicitly partial); a failure to read standard SPL accounts throws.
export async function scanTokenAccounts(connection, owner) {
  const [classic, token2022] = await Promise.allSettled([
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, "confirmed"),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }, "confirmed"),
  ]);

  if (classic.status === "rejected") throw classic.reason;

  const warnings = [];
  let entries = toEntries(classic.value);
  if (token2022.status === "fulfilled") {
    entries = entries.concat(toEntries(token2022.value));
  } else {
    warnings.push(
      `Token-2022 accounts couldn't be scanned (${token2022.reason?.message || "RPC error"}). These results only cover standard SPL Token accounts.`
    );
  }
  return { entries, warnings };
}

export async function readBalance(connection, owner) {
  return connection.getBalance(owner, "confirmed");
}

// One close-account instruction per account. Destination (rent recipient) and authority are
// both the connected wallet, so reclaimed rent always goes back to the owner.
export async function buildCloseTransaction(connection, owner, accounts, blockhashInfo) {
  const { blockhash, lastValidBlockHeight } = blockhashInfo || (await connection.getLatestBlockhash("confirmed"));
  const transaction = new Transaction({ feePayer: owner, blockhash, lastValidBlockHeight });
  for (const account of accounts) {
    transaction.add(
      createCloseAccountInstruction(new PublicKey(account.address), owner, owner, [], new PublicKey(account.programId))
    );
  }
  return transaction;
}

// Network fee (lamports) the cluster reports for each batch, summed. Returns
// { feeLamports, perBatch } where feeLamports is null if any batch couldn't be priced.
export async function estimateCloseFees(connection, owner, batches) {
  const blockhashInfo = await connection.getLatestBlockhash("confirmed");
  const perBatch = [];
  for (const accounts of batches) {
    const transaction = await buildCloseTransaction(connection, owner, accounts, blockhashInfo);
    const { value } = await connection.getFeeForMessage(transaction.compileMessage(), "confirmed");
    perBatch.push(typeof value === "number" ? value : null);
  }
  const known = perBatch.every((fee) => fee !== null);
  return { feeLamports: known ? perBatch.reduce((sum, fee) => sum + fee, 0) : null, perBatch };
}

// Checks which of the given accounts no longer exist on-chain.
export async function verifyClosed(connection, addresses) {
  const closed = [];
  const stillOpen = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const slice = addresses.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(
      slice.map((address) => new PublicKey(address)),
      "confirmed"
    );
    slice.forEach((address, index) => (infos[index] ? stillOpen : closed).push(address));
  }
  return { closed, stillOpen };
}

// Closes one batch: build -> inspect -> simulate -> wallet signature -> submit -> confirm ->
// verify the accounts are gone. Throws StageError (never resolves) if any step fails.
export async function closeAccountsBatch({ connection, owner, accounts, signTransaction, onStage }) {
  onStage?.("preparing");
  const transaction = await buildCloseTransaction(connection, owner, accounts);

  const inspection = await inspectTransaction(connection, transaction, owner);
  if (inspection.problems.length) {
    throw new StageError("prepare", inspection.problems.join(" "), { submitted: false, inspection });
  }

  onStage?.("simulating");
  await simulateWithCost(connection, transaction, owner);

  const { signature } = await signSendConfirm({
    connection,
    transaction,
    signTransaction,
    onStage,
    context: { transactionFormat: "legacy", extra: { kind: "close-token-accounts", accounts: accounts.length } },
  });

  onStage?.("verifying");
  const addresses = accounts.map((account) => account.address);
  let verdict = await verifyClosed(connection, addresses);
  // Read-only polling: an RPC node can lag a moment behind the confirmed transaction.
  for (let attempt = 0; attempt < 3 && verdict.stillOpen.length; attempt += 1) {
    await sleep(1500);
    verdict = await verifyClosed(connection, addresses);
  }
  if (verdict.stillOpen.length) {
    throw new StageError(
      "verification",
      `The transaction confirmed, but ${verdict.stillOpen.length} of ${addresses.length} accounts still exist on-chain.`,
      { submitted: true, signature, extra: { stillOpen: verdict.stillOpen } }
    );
  }

  return { signature, closed: verdict.closed };
}
