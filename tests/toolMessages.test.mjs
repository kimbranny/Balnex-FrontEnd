import { loadSrc, makeRunner } from "./load.mjs";

const M = await loadSrc("lib/toolMessages.js");
const t = makeRunner();
const err = (stage, message, details = {}) => ({ stage, message, details });
const info = (e, action) => M.toolFailureInfo(e, action);

{
  const i = info(err("prepare", "boom"), "closing these accounts");
  t.ok("prepare: nothing moved, names the action", i.title === "Couldn't prepare closing these accounts" && i.outcome.includes("No SOL or tokens moved"));
  t.ok("body passes the underlying message through", i.body === "boom");
}
{
  const i = info(err("simulation", "bad"), "closing these accounts");
  t.ok("simulation: capitalised action, nothing sent", i.title === "Closing these accounts would fail" && i.outcome.startsWith("Nothing was sent"));
}
{
  const cancelled = info(err("signing", "You cancelled the request in your wallet.", { submitted: false }));
  t.ok("signing cancel is flagged and friendly", cancelled.cancelled === true && cancelled.title === "Cancelled in your wallet");
  const other = info(err("signing", "Phantom returned its internal error (-32603)."));
  t.ok("other signing failures are not marked cancelled", other.cancelled === false && other.title === "Wallet signing failed");
}
t.ok("submission: rejected, nothing moved", info(err("submission", "x")).outcome.includes("No SOL or tokens moved"));
{
  const failed = info(err("confirmation", "On-chain failure", { landed: "failed", signature: "SIG1", submitted: true }));
  t.ok("landed failed: only the fee is spent, signature kept", failed.title.includes("failed on-chain") && failed.outcome.includes("Only the network fee") && failed.signature === "SIG1");
  const unknown = info(err("confirmation", "not yet", { landed: "unknown", signature: "SIG2", submitted: true }));
  t.ok("unconfirmed: never claims success, advises checking before retry", unknown.title.includes("awaiting confirmation") && unknown.outcome.includes("scan again"));
  const done = info(err("confirmation", "x", { landed: "confirmed" }));
  t.ok("already completed is reported as such", done.title === "Already completed");
}
t.ok("verification failure is not reported as success", info(err("verification", "still open", { submitted: true })).title.includes("couldn't be verified"));
t.ok("unknown stage -> generic, no claim about funds", info(err("???", "x")).outcome.includes("Check your wallet activity"));
t.ok("plain Error (no stage) is handled", info(new Error("kaboom")).body === "kaboom" && info(new Error("kaboom")).title === "Something went wrong");
t.ok("undefined error is handled", info(undefined).body === "Unknown error.");
t.ok("default action wording", info(err("prepare", "x")).title === "Couldn't prepare the transaction");

process.exit(t.done("tool failure messages") ? 1 : 0);
