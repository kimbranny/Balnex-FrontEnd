import ToolsDashboard from "../components/tools/ToolsDashboard";
import { TOOL_PAGES } from "./tools";

// Route target for #/tools and #/tools/<slug>. (Named EcosystemTools so it cannot clash with the ./tools folder on case-insensitive file systems.)
export default function EcosystemTools({ tool }) {
  const ToolPage = tool ? TOOL_PAGES[tool] : null;
  return ToolPage ? <ToolPage /> : <ToolsDashboard />;
}
