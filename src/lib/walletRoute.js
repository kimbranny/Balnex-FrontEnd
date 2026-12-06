// Which wallet route is in use, for failure reports. Read-only, public facts only (no keys, no secrets).
// `wallet` is the object from useWallet().wallet ({ adapter, readyState }); `win` defaults to the browser window.
const safe = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

export function describeWalletRoute(wallet, { win = typeof window === "undefined" ? undefined : window, declared = null, feePayer = null } = {}) {
  const adapter = wallet?.adapter;
  const standard = safe(() => adapter?.wallet); // set only by Wallet Standard adapters (incl. Mobile Wallet Adapter)
  const phantom = safe(() => win?.phantom?.solana);
  const ua = safe(() => String(win?.navigator?.userAgent || ""));
  const name = safe(() => adapter?.name) ?? null;
  const walletPublicKey = safe(() => adapter?.publicKey?.toBase58?.()) ?? null;
  return {
    adapterName: name,
    adapterUrl: safe(() => adapter?.url) ?? null,
    readyState: safe(() => adapter?.readyState) ?? safe(() => wallet?.readyState) ?? null,
    connected: safe(() => adapter?.connected) ?? null,
    // Wallet Standard adapters expose the underlying wallet: its name and which signing features it offers.
    standardWalletName: safe(() => standard?.name) ?? null,
    standardFeatures: safe(() => Object.keys(standard?.features || {})) ?? null,
    isWalletStandardAdapter: !!standard,
    isMobileWalletAdapter: /mobile wallet adapter/i.test(`${name || ""} ${safe(() => standard?.name) || ""}`),
    supportedTransactionVersions: safe(() => [...(adapter?.supportedTransactionVersions || [])]) ?? null,
    // Injected-provider facts (what a browser extension or Phantom's in-app browser provides).
    injectedPhantomProvider: !!phantom,
    injectedIsPhantom: safe(() => phantom?.isPhantom === true),
    injectedSolanaGlobal: safe(() => !!win?.solana),
    userAgent: ua ? ua.slice(0, 240) : null,
    looksMobile: ua ? /android|iphone|ipad|mobile/i.test(ua) : null,
    touchPoints: safe(() => win?.navigator?.maxTouchPoints) ?? null,
    walletPublicKey,
    walletMatchesFeePayer: walletPublicKey && feePayer ? walletPublicKey === feePayer : null,
    declaredDependencies: declared, // ranges from package.json (the installed versions are in package-lock.json)
  };
}
