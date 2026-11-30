import ToolShell from "../../components/tools/ToolShell";
import ToolInfoList from "../../components/tools/ToolInfoList";

export default function NftBurner() {
  return (
    <ToolShell slug="nft">
      <ToolInfoList
        title="What it will do"
        items={[
          "Show the NFTs in your wallet with their metadata and collection, where available.",
          "Let you select NFTs to destroy and review them before signing.",
        ]}
      />
      <ToolInfoList
        title="Safeguards"
        items={[
          "Only NFT standards with a verified implementation will be supported. Others will be shown as unsupported, never attempted with guessed instructions.",
          "Compressed NFTs will be offered only if a verified compatible implementation is available.",
          "Destroying an NFT is permanent. A prominent warning and a second confirmation will be required.",
          "Recovering SOL from NFT accounts is not guaranteed.",
        ]}
      />
    </ToolShell>
  );
}
