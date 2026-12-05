// Which transaction format Create Pool and Remove Liquidity build by default. (Add Liquidity is not changed.)
//
// Devnet: legacy (no address lookup table). On Devnet the Raydium SDK's V0 message uses its hard-coded lookup table, and
// real-device signing tests (Phantom 26.44.0 on Android and on desktop, 2026-12-05) showed Phantom failing with -32603 for ANY
// V0 message that uses that table (while legacy, plain V0 and a no-table control all sign). The legacy message carries the
// same instructions, signers and accounts; only the six table accounts become ordinary keys (tests/poolLegacyReal.test.mjs).
// Mainnet: unchanged (V0 + the SDK's lookup table); nothing here was tested against Mainnet.
export const poolBuildsLegacyByDefault = (cluster) => cluster === "devnet";
