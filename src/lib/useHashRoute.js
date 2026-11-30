import { useCallback, useEffect, useState } from "react";
import { buildHash, parseHash, resolveRoute } from "./router";

// Keeps the current page in the URL hash so refresh, back/forward and deep links work.
// Returns the current route ({ page, tool }) and a navigate(page, tool?) function.
export function useHashRoute() {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));

  useEffect(() => {
    const sync = () => {
      const { route: next, rewrite } = resolveRoute(window.location.hash);
      setRoute((prev) => (prev.page === next.page && prev.tool === next.tool ? prev : next));
      // replaceState does not fire hashchange, so this cannot loop.
      if (rewrite) window.history.replaceState(null, "", rewrite);
    };

    const onHashChange = () => {
      sync();
      window.scrollTo({ top: 0, behavior: "smooth" });
    };

    sync(); // normalises an odd hash on first load, without scrolling
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((page, tool = null) => {
    const target = buildHash(page, tool);
    if (window.location.hash === target) return; // already there; nothing to do
    window.location.hash = target; // fires hashchange, which updates the route
  }, []);

  return { route, navigate };
}
