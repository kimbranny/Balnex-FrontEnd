// Ecosystem Tools registry: the single list the dashboard, the menu and the tool pages read.
// Slugs must match TOOL_SLUGS in src/lib/router.js (tests/router.test.mjs checks this).
//
// Phase 2: every tool is "coming-soon". A tool only becomes "live" once its
// transactions have been implemented AND verified; until then the UI says so.

// BALNEX service fee for the new tools, in SOL. Network fees are separate and are always
// shown before signing once the tools are live.
export const SERVICE_FEE_SOL = 0;

export const STATUS_LABELS = {
  "coming-soon": "Coming soon",
};

export const TOOLS = [
  {
    slug: "reclaim",
    title: "Reclaim SOL",
    icon: "◎",
    status: "coming-soon",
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
