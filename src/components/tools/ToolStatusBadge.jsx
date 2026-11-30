import { statusLabel } from "../../tools/registry";

export default function ToolStatusBadge({ status }) {
  return <span className="tool-badge">{statusLabel(status)}</span>;
}
