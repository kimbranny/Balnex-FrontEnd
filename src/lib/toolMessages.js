// Plain-language failure text for the Ecosystem Tools. It maps the staged errors thrown by
// the transaction runner (src/lib/txRunner.js) to a title, an honest "did any money move?"
// line and the underlying message.
//
// txRunner's own userMessage() is worded for Raydium pools ("Couldn't prepare the pool"),
// so the tools use this generic version instead. Pure and dependency-free so it can be
// unit tested; it only reads `error.stage`, `error.message` and `error.details`.

const capitalize = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

export function toolFailureInfo(error, action = "the transaction") {
  const stage = error?.stage || "unknown";
  const details = error?.details || {};
  const body = error?.message || "Unknown error.";
  const base = { body, signature: details.signature ?? null, submitted: details.submitted ?? null, cancelled: false };

  if (stage === "prepare") {
    return {
      ...base,
      title: `Couldn't prepare ${action}`,
      outcome: "Nothing was sent. No SOL or tokens moved.",
    };
  }
  if (stage === "simulation") {
    return {
      ...base,
      title: `${capitalize(action)} would fail`,
      outcome: "Nothing was sent. The network checked it before your wallet opened, so no SOL or tokens moved.",
    };
  }
  if (stage === "signing") {
    const cancelled = /cancel/i.test(body);
    return {
      ...base,
      cancelled,
      title: cancelled ? "Cancelled in your wallet" : "Wallet signing failed",
      outcome: "Nothing was submitted. No SOL or tokens moved.",
    };
  }
  if (stage === "submission") {
    return {
      ...base,
      title: "The network rejected the transaction",
      outcome: "It wasn't accepted by the network. No SOL or tokens moved.",
    };
  }
  if (stage === "confirmation") {
    if (details.landed === "confirmed") {
      return { ...base, title: "Already completed", outcome: "A previous transaction went through. Nothing more was sent." };
    }
    if (details.landed === "failed") {
      return {
        ...base,
        title: "Submitted, but it failed on-chain",
        outcome: "The transaction was processed and failed, so it had no effect. Only the network fee is spent.",
      };
    }
    return {
      ...base,
      title: "Submitted, still awaiting confirmation",
      outcome: "We couldn't confirm it in time. It may still succeed. Check the transaction link, then scan again before trying again.",
    };
  }
  if (stage === "verification") {
    return {
      ...base,
      title: "Confirmed, but the result couldn't be verified",
      outcome: "The transaction went through, but BALNEX couldn't confirm the expected result on-chain. Check the transaction link.",
    };
  }
  return {
    ...base,
    title: "Something went wrong",
    outcome: "We couldn't tell how far it got. Check your wallet activity before trying again.",
  };
}
