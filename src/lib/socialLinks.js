// Optional social links for a token (website, X/Twitter, Telegram, Discord). Pure (no imports): the browser form, the
// metadata builder and the upload server all use these same rules, so nothing the server would refuse is ever sent.
//
// Links are published inside the token's off-chain metadata JSON (Metaplex-style `external_url` plus the widely used
// `extensions` object). They are NOT a separate on-chain record. Whether a link was really published is decided by the
// metadata upload and the post-creation check, never by this module.

export const SOCIAL_FIELDS = [
  { key: "website", label: "Website", placeholder: "https://yourproject.com", hosts: null },
  { key: "twitter", label: "X (Twitter)", placeholder: "https://x.com/yourhandle", hosts: ["x.com", "twitter.com"] },
  { key: "telegram", label: "Telegram", placeholder: "https://t.me/yourgroup", hosts: ["t.me", "telegram.me", "telegram.dog"] },
  { key: "discord", label: "Discord", placeholder: "https://discord.gg/yourinvite", hosts: ["discord.gg", "discord.com", "discordapp.com"] },
];
export const SOCIAL_KEYS = SOCIAL_FIELDS.map((f) => f.key);
export const MAX_SOCIAL_URL_CHARS = 200;
export const EMPTY_SOCIALS = { website: "", twitter: "", telegram: "", discord: "" };

// -> { ok: true, value } (value "" when nothing was entered) | { ok: false, error }
// A missing scheme is completed with https:// (shown back to the user in the review); any other scheme is refused.
export function validateSocialLink(key, raw) {
  const field = SOCIAL_FIELDS.find((f) => f.key === key);
  if (!field) return { ok: false, error: "Unknown link type." };
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: "" };
  if (typeof raw !== "string") return { ok: false, error: "Enter the link as text." };
  const text = raw.trim();
  if (text === "") return { ok: true, value: "" };
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return { ok: false, error: "A link can't contain spaces or hidden characters." };
  if (text.length > MAX_SOCIAL_URL_CHARS) return { ok: false, error: `Keep the link under ${MAX_SOCIAL_URL_CHARS} characters.` };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!hasScheme && /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]*\.[^/]*:\d+(\/|$)/.test(text)) {
    return { ok: false, error: "Links must start with https:// (other kinds of links aren't allowed)." };
  }
  let url;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return { ok: false, error: `That doesn't look like a valid link. Example: ${field.placeholder}` };
  }
  if (url.protocol !== "https:") return { ok: false, error: "Links must start with https://." };
  if (url.username || url.password) return { ok: false, error: "Links can't contain a username or password." };
  if (url.port) return { ok: false, error: "Links can't use a custom port." };
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host)) return { ok: false, error: `That doesn't look like a valid link. Example: ${field.placeholder}` };
  if (field.hosts && !field.hosts.includes(host)) {
    return { ok: false, error: `This must be a ${field.label} link (${field.hosts.map((h) => `${h}/…`).join(" or ")}).` };
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (field.hosts && (path === "" || path === "/")) return { ok: false, error: `Add your ${field.label} profile or group to the link. Example: ${field.placeholder}` };
  const value = `https://${host}${path}${url.search}${url.hash}`;
  if (value.length > MAX_SOCIAL_URL_CHARS) return { ok: false, error: `Keep the link under ${MAX_SOCIAL_URL_CHARS} characters.` };
  return { ok: true, value };
}

// values: { website, twitter, telegram, discord } (strings; missing = empty)
// -> { links: only the non-empty, normalised ones, errors: { key: message }, hasErrors, count }
export function normalizeSocials(values = {}) {
  const links = {};
  const errors = {};
  for (const key of SOCIAL_KEYS) {
    const r = validateSocialLink(key, values?.[key]);
    if (!r.ok) errors[key] = r.error;
    else if (r.value) links[key] = r.value;
  }
  return { links, errors, hasErrors: Object.keys(errors).length > 0, count: Object.keys(links).length };
}
