// Reclaim SOL: decides which token accounts are safe to close. Pure functions (no web3.js,
// no network) so every rule can be unit tested in plain Node.
//
// Input entries come from getParsedTokenAccountsByOwner (jsonParsed):
//   { address, programId, lamports, info }
// where `info` is account.data.parsed.info (mint, owner, state, tokenAmount, delegate,
// closeAuthority, isNative, extensions...). Everything here is derived from that real
// on-chain data; nothing is estimated or invented.
//
// Philosophy: be conservative. An account is eligible only when EVERY check passes; anything
// we can't read or don't recognise is reported as ineligible with the reason. (The token
// programs themselves also refuse to close a non-empty account, so this is a second guard.)

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPSuEb";

// Accounts closed per transaction. A close instruction adds ~39 bytes (its 32-byte account key
// plus ~7 bytes of instruction data/indexes); 20 keeps the transaction around 900 bytes, safely
// under Solana's 1232-byte limit even when both token programs appear in one batch.
export const CLOSE_BATCH_SIZE = 20;

// Token-2022 account extensions known not to block closing an empty account.
// Anything else is treated as unverified and the account is left alone.
const SAFE_EXTENSIONS = new Set(["immutableOwner", "memoTransfer", "nonTransferableAccount"]);

const PROGRAM_LABELS = {
  [TOKEN_PROGRAM]: "SPL Token",
  [TOKEN_2022_PROGRAM]: "Token-2022",
};

export const programLabel = (programId) => PROGRAM_LABELS[programId] || "Unknown program";

export function lamportsToSol(lamports) {
  const value = BigInt(Math.trunc(Number(lamports) || 0));
  const whole = value / 1_000_000_000n;
  const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function parseAmount(info) {
  const raw = info?.tokenAmount?.amount;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}

// Returns { address, mint, programId, programLabel, lamports, eligible, reasons, notes, caution }.
//   reasons: why it is NOT eligible (empty when eligible)
//   notes:   neutral facts worth showing for an eligible account
//   caution: set for an eligible account tied to a launch or pool you made; it starts
//            deselected so it is never closed by accident
export function classifyTokenAccount(entry, { owner, protectedMints = new Set() } = {}) {
  const { address, programId, lamports, info } = entry || {};
  const reasons = [];
  const notes = [];
  let caution = null;

  const result = () => ({
    address,
    mint: info?.mint || null,
    programId,
    programLabel: programLabel(programId),
    lamports: Number.isSafeInteger(lamports) ? lamports : 0,
    eligible: reasons.length === 0,
    reasons,
    notes,
    caution: reasons.length === 0 ? caution : null,
  });

  if (!address || !info || typeof info !== "object") {
    reasons.push("This account's data couldn't be read, so it was left alone.");
    return result();
  }

  if (!Number.isSafeInteger(lamports) || lamports <= 0) {
    reasons.push("Its rent balance couldn't be read.");
  }

  if (owner && info.owner !== owner) {
    reasons.push("It isn't owned by your connected wallet.");
  }

  if (info.state !== "initialized") {
    reasons.push(
      info.state === "frozen"
        ? "It is frozen by the token's freeze authority, so it can't be closed."
        : `Its state is "${info.state ?? "unknown"}", not an initialized account.`
    );
  }

  const amount = parseAmount(info);
  if (amount === null) {
    reasons.push("Its token balance couldn't be read.");
  } else if (amount !== 0n) {
    const shown = info.tokenAmount?.uiAmountString ?? info.tokenAmount?.amount;
    reasons.push(`It still holds ${shown} tokens. Only empty accounts can be closed.`);
  }

  if (info.delegate) {
    reasons.push("It has a delegate approval set. Revoke the delegate first.");
  }

  if (info.closeAuthority && info.closeAuthority !== owner) {
    reasons.push("Another address holds this account's close authority, so your wallet can't close it.");
  }

  for (const ext of Array.isArray(info.extensions) ? info.extensions : []) {
    const name = ext?.extension;
    if (SAFE_EXTENSIONS.has(name)) continue;
    if (name === "transferFeeAmount") {
      const withheld = ext?.state?.withheldAmount;
      if (withheld === undefined || withheld === null || Number(withheld) !== 0) {
        reasons.push("It has withheld Token-2022 transfer fees. They must be harvested before it can close.");
      }
      continue;
    }
    reasons.push(`It uses the Token-2022 "${name ?? "unknown"}" extension, which BALNEX can't verify as safe to close.`);
  }

  if (info.isNative) {
    notes.push("Wrapped SOL account (empty).");
  }
  if (info.closeAuthority && info.closeAuthority === owner) {
    notes.push("Your wallet is also its close authority.");
  }
  if (info.mint && protectedMints.has(info.mint)) {
    caution = "Linked to a token launch or pool you created here. It starts unselected.";
  }

  return result();
}

export function classifyAll(entries, options) {
  return (entries || []).map((entry) => classifyTokenAccount(entry, options));
}

// Splits classified accounts into eligible / ineligible and totals the rent that closing the
// eligible ones would return. `defaultSelected` omits accounts flagged with a caution.
export function summarizeScan(classified) {
  const eligible = classified.filter((a) => a.eligible);
  const ineligible = classified.filter((a) => !a.eligible);
  return {
    eligible,
    ineligible,
    defaultSelected: eligible.filter((a) => !a.caution).map((a) => a.address),
    totalLamports: eligible.reduce((sum, a) => sum + a.lamports, 0),
  };
}

export function sumLamports(accounts) {
  return accounts.reduce((sum, a) => sum + a.lamports, 0);
}

// Groups items (addresses or classified accounts) into transactions of at most `size`,
// keeping their order.
export function planBatches(items, size = CLOSE_BATCH_SIZE) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}
