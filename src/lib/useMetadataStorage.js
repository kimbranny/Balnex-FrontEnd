import { useEffect, useState } from "react";
import { checkStorage } from "./tokenMetadata";

// "checking" | "ready" | "off" | "unknown". Asked of BALNEX's own upload endpoint (no key involved).
// Only "off" skips uploading: while checking or when the endpoint can't be reached, creation still tries the
// upload, so a person who saw "your logo will be uploaded" is never silently given a token without it.
export function useMetadataStorage() {
  const [state, setState] = useState("checking");
  useEffect(() => {
    let live = true;
    checkStorage().then((result) => {
      if (live) setState(result);
    });
    return () => {
      live = false;
    };
  }, []);
  return state;
}
