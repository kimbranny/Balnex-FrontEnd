// Browser side of metadata hosting. Talks only to this site's /api/metadata route.
let statusPromise = null;

// { configured: boolean }. A missing route (local dev) or any failure counts as "not configured",
// so the UI never promises hosting that isn't available.
export function getMetadataStorageStatus() {
  if (!statusPromise) {
    statusPromise = fetch("/api/metadata", { signal: AbortSignal.timeout(6000) })
      .then((r) => (r.ok ? r.json() : { configured: false }))
      .then((j) => ({ configured: j?.configured === true }))
      .catch(() => ({ configured: false }));
  }
  return statusPromise;
}

// Uploads the logo (data URL) + fields; returns the metadata URI. Throws a readable Error.
export async function uploadMetadata(payload) {
  let res;
  try {
    res = await fetch("/api/metadata", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw new Error("Couldn't reach the metadata storage service. Nothing was created. Check your connection and try again.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.uri) throw new Error(json.error || `Metadata upload failed (HTTP ${res.status}). Nothing was created.`);
  return json.uri;
}
