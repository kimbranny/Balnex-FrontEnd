// Ecosystem Tools registry: the single list the dashboard, the menu and the tool pages read.
// Slugs must match TOOL_SLUGS in src/lib/router.js (tests/router.test.mjs checks this).
//
// Status values:
//   "coming-soon"  not built yet; the page is informational only
//   "beta"         built and sends real transactions, but NOT yet tested on-chain
// Nothing is marked fully live until it has been verified on-chain.

// BALNEX service fee for the new tools, in SOL. Network fees are separate and are always
// shown before signing once the tools are live.
export const SERVICE_FEE_SOL = 0;

export const STATUS_LABELS = {
  "coming-soon": "Coming soon",
  beta: "Beta · untested on-chain",
};

// Short form for tight spaces such as the menu.
export const STATUS_SHORT_LABELS = {
  "coming-soon": "Coming soon",
  beta: "Beta",
};

export const TOOLS = [
  {
    slug: "reclaim",
    title: "Reclaim SOL",
    icon: "◎",
    status: "beta",
    summary: "Find empty token accounts in your wallet and close the safe ones to recover their rent deposit.",
  },
  {
    slug: "burner",
    title: "Token Burner",
    icon: "✺",
    status: "coming-soon",
    summary: "Permanently destroy tokens you no longer want, after a full review and confirmation.",
  },
  {
    slug: "nft",
    title: "NFT Burner",
    icon: "▣",
    status: "coming-soon",
    summary: "Clean up NFTs you don't want. Only standards with verified support will be offered.",
  },
  {
    slug: "swap",
    title: "Swap",
    icon: "⇄",
    status: "coming-soon",
    summary: "Swap tokens using live Jupiter quotes, with price impact, slippage and fees shown up front.",
  },
  {
    slug: "send",
    title: "Mass Send",
    icon: "➤",
    status: "coming-soon",
    summary: "Send several tokens or NFTs to one wallet, split into as few transactions as safely possible.",
  },
  {
    slug: "revoke",
    title: "Revoke Permissions",
    icon: "⊘",
    status: "coming-soon",
    summary: "Review token delegate approvals and authorities tied to your wallet, and revoke the ones you choose.",
  },
];

export function getTool(slug) {
  return TOOLS.find((tool) => tool.slug === slug) || null;
}

export function statusLabel(status) {
  return STATUS_LABELS[status] || "Unavailable";
}

export function statusShortLabel(status) {
  return STATUS_SHORT_LABELS[status] || "Unavailable";
}

// True when the tool has real functionality (as opposed to an informational page).
export const isAvailable = (tool) => tool.status !== "coming-soon";
