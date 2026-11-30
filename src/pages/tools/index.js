import ReclaimSol from "./ReclaimSol";
import TokenBurner from "./TokenBurner";
import NftBurner from "./NftBurner";
import Swap from "./Swap";
import MassSend from "./MassSend";
import RevokePermissions from "./RevokePermissions";

// slug -> page component. Slugs match src/tools/registry.js and src/lib/router.js.
export const TOOL_PAGES = {
  reclaim: ReclaimSol,
  burner: TokenBurner,
  nft: NftBurner,
  swap: Swap,
  send: MassSend,
  revoke: RevokePermissions,
};
