import { TOOLS, statusShortLabel } from "../../tools/registry";
import "../../styles/tools.css";

// The "Ecosystem Tools" group inside the hamburger menu. Lives under the main navigation
// so the primary list stays short.
export default function ToolsMenuGroup({ route, onNavigate }) {
  return (
    <>
      <div className="menu-heading">ECOSYSTEM TOOLS</div>
      {TOOLS.map((tool) => {
        const selected = route.page === "tools" && route.tool === tool.slug;
        return (
          <button
            key={tool.slug}
            type="button"
            className={selected ? "nav-item nav-sub selected" : "nav-item nav-sub"}
            onClick={() => onNavigate("tools", tool.slug)}
          >
            <span className="nav-icon">{tool.icon}</span>
            {tool.title}
            <span className="nav-soon">{statusShortLabel(tool.status)}</span>
          </button>
        );
      })}
    </>
  );
}
