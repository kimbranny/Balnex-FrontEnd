// Token-creation transaction plan: metadata + authority revocation. TWO kinds of check, both offline:
//  - STATIC: reads src/App.jsx and src/lib/metadata.js as text and checks instruction ORDER and signer wiring.
//    This guards against accidental reordering; it does not execute the transaction builder (the Solana
//    libraries aren't installed here) and is not evidence the transaction succeeds on-chain.
//  - MOCKED/PURE: tests the encoder bytes, the stop-instead-of-drop rule, and verification against fake chain reads.
import fs from "node:fs";
import { loadSrc, makeRunner } from "./load.mjs";

const app = fs.readFileSync("src/App.jsx", "utf8");
const meta = fs.readFileSync("src/lib/metadata.js", "utf8");
const C = await loadSrc("lib/metadataCodec.js");
const M = await loadSrc("lib/tokenMetadata.js", "");
const t = makeRunner();
const at = (needle, from = 0) => app.indexOf(needle, from);

// ---- STATIC: ordering and signers ----
const iCreate = at("SystemProgram.createAccount");
const iInit = at("createInitializeMintInstruction(");
const iAta = at("createAssociatedTokenAccountInstruction(");
const iMintTo = at("createMintToCheckedInstruction(");
const iMeta = at("transaction.add(metadataInstruction)");
const iRevoke = at("AuthorityType.MintTokens");
t.ok("static: all creation steps are present", [iCreate, iInit, iAta, iMintTo, iMeta, iRevoke].every((i) => i > 0));
t.ok("static: order is create account -> init mint -> ATA -> mint supply -> metadata -> revoke mint authority", iCreate < iInit && iInit < iAta && iAta < iMintTo && iMintTo < iMeta && iMeta < iRevoke);
t.ok("static: metadata is created BEFORE the mint authority is revoked (the program needs that signature)", iMeta < iRevoke);
const initCall = app.slice(iInit, app.indexOf(");", iInit));
t.ok("static: mint authority starts as the connected wallet; freeze authority is chosen at init (wallet or none)", /publicKey,\s*freezeAuthority === "retain" \? publicKey : null/.test(initCall));
const revokeCall = app.slice(iRevoke - 120, iRevoke + 120);
t.ok("static: the revoke signs with the wallet, sets the new authority to none", /mintKeypair\.publicKey,\s*publicKey,\s*AuthorityType\.MintTokens,\s*null/.test(revokeCall.replace(/\s+/g, " ").replace(/\( /g, "(")) || /publicKey,\s*AuthorityType\.MintTokens,\s*null/.test(revokeCall));
t.ok("static: the metadata account is created locked iff Update Authority = revoke, in the same instruction (no later update needed)", /isMutable: updateAuthority !== "revoke"/.test(app));
t.ok("static: verification expects the same mutability", /isMutable: updateAuthority !== "revoke"(, socials: [^}]*)? \}/.test(app));
const keys = meta.slice(meta.indexOf("export function createMetadataInstruction"), meta.indexOf("export function setImmutableInstruction"));
t.ok("static: create-metadata names mint authority, payer and update authority as the wallet, all signing", (keys.match(/pubkey: owner, isSigner: true/g) || []).length === 3);
t.ok("static: the mint account itself is not a signer of the metadata instruction", /pubkey: new PublicKey\(mint\), isSigner: false/.test(keys));
t.ok("static: Update Authority is separate from mint/freeze authority (a Metaplex field, not a token-program authority)", /update authority/.test(keys) && !/AuthorityType\.(Mint|Freeze)/.test(meta));

// ---- PURE: encoder ----
const a = C.encodeCreateMetadataV3({ name: "Tok", symbol: "TK", uri: "https://x/y.json", isMutable: true });
const b = C.encodeCreateMetadataV3({ name: "Tok", symbol: "TK", uri: "https://x/y.json", isMutable: false });
const diff = [...a].map((v, i) => (v !== b[i] ? i : -1)).filter((i) => i >= 0);
t.ok("encoder: mutable vs locked differ in exactly one byte (the is_mutable flag)", a.length === b.length && diff.length === 1 && a[diff[0]] === 1 && b[diff[0]] === 0);
const tooLong = (f) => { try { f(); return false; } catch { return true; } };
t.ok("encoder: over-long name / symbol / URI are rejected, not truncated", tooLong(() => C.encodeCreateMetadataV3({ name: "x".repeat(33), symbol: "A", isMutable: true })) && tooLong(() => C.encodeCreateMetadataV3({ name: "A", symbol: "x".repeat(11), isMutable: true })) && tooLong(() => C.encodeCreateMetadataV3({ name: "A", symbol: "A", uri: "u".repeat(201), isMutable: true })));

// ---- PURE: never silently drop metadata when it can't be added later ----
t.ok("revoking mint authority + metadata can't be included => stop (nothing sent)", /nothing was sent/.test(M.metadataDropProblem({ mintAuthority: "revoke" })));
t.ok("keeping mint authority => creating without metadata is allowed (still reported to the user)", M.metadataDropProblem({ mintAuthority: "retain" }) === "");
t.ok("static: the stop happens before the instruction is removed and the error is not swallowed by the simulation catch",
  at("metadataDropProblem({ mintAuthority })") > 0 && at("metadataDropProblem({ mintAuthority })") < at("transaction.instructions = transaction.instructions.filter") && /if \(simErr\?\.details\?\.preformatted\) throw simErr/.test(app));
t.ok("static: creation without metadata is always reported (notify) and recorded as metadataAttached=false", /created without it/.test(app) && /metadataAttached = false/.test(app));

// ---- MOCKED chain reads: verification reflects the FINAL on-chain state, never assumed ----
const onChain = (o = {}) => async () => ({ status: "ok", name: "Tok", symbol: "TK", uri: "", isMutable: true, updateAuthority: "W", ...o });
const exp = (o = {}) => ({ name: "Tok", symbol: "TK", uri: "", isMutable: true, ...o });
const v = (read, e) => M.verifyTokenMetadata({ mint: "M", expected: e }, { readMetadata: read, fetchImpl: async () => ({ ok: false, status: 404 }) });
t.ok("mutable expected + mutable on-chain: verified", (await v(onChain(), exp())).state === "verified");
t.ok("locked expected + locked on-chain: verified", (await v(onChain({ isMutable: false }), exp({ isMutable: false }))).state === "verified");
t.ok("locked expected but still mutable on-chain: mismatch, not success", (await v(onChain({ isMutable: true }), exp({ isMutable: false }))).state === "mismatch");
t.ok("mutable expected but locked on-chain: mismatch", (await v(onChain({ isMutable: false }), exp({ isMutable: true }))).state === "mismatch");
t.ok("no metadata account after a creation that expected one: 'missing', not success", (await v(async () => ({ status: "none" }), exp())).state === "missing");
t.ok("RPC failure while verifying: 'unavailable', not success", (await v(async () => { throw new Error("rpc down"); }, exp())).state === "unavailable");
t.ok("URI expected but its file unreachable: 'onchain_only' (incomplete), not 'verified'", (await v(onChain({ uri: "https://x/y.json" }), exp({ uri: "https://x/y.json" }))).state === "onchain_only");
t.done("creationPlan (static source checks + mocked reads; not live-chain evidence)");
