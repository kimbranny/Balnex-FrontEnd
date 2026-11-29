// Off-chain token metadata (Metaplex JSON standard): validation and building. Pure logic, shared by
// the browser form and the serverless upload route (api/metadata.js), so both enforce the same rules.
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_DESCRIPTION = 500;
export const MAX_URI_BYTES = 200; // on-chain limit for the metadata URI

// Magic-byte check: don't trust the declared MIME type of an upload.
export function sniffImageType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

// "data:image/png;base64,...." -> { bytes, type } or throws a user-readable Error
export function decodeImageDataUrl(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw new Error("The logo must be a PNG, JPG or WEBP image.");
  const bytes = Uint8Array.from(Buffer.from(m[2], "base64"));
  if (bytes.length === 0) throw new Error("The logo file is empty.");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("The logo must be smaller than 2MB.");
  const type = sniffImageType(bytes);
  if (!type) throw new Error("The logo isn't a valid PNG, JPG or WEBP image.");
  return { bytes, type };
}

const clean = (v) => String(v ?? "").trim();

// Returns "" for empty (optional) values, a normalised https URL, or throws a readable Error.
export function normalizeWebsite(value) {
  const v = clean(value);
  if (!v) return "";
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    throw new Error("The website isn't a valid link.");
  }
  if (url.protocol !== "https:") throw new Error("The website link must use https://.");
  if (!url.hostname.includes(".")) throw new Error("The website isn't a valid link.");
  return url.toString();
}

export function normalizeTwitter(value) {
  const v = clean(value);
  if (!v) return "";
  const handle = /^(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/@?([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i.exec(v)?.[1] || /^@?([A-Za-z0-9_]{1,15})$/.exec(v)?.[1];
  if (!handle) throw new Error("Enter your X/Twitter handle (like @balnex) or profile link.");
  return `https://x.com/${handle}`;
}

export function normalizeTelegram(value) {
  const v = clean(value);
  if (!v) return "";
  const handle = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_+]{3,64})\/?$/i.exec(v)?.[1] || /^@?([A-Za-z0-9_]{5,32})$/.exec(v)?.[1];
  if (!handle) throw new Error("Enter your Telegram username (like @balnex) or t.me link.");
  return `https://t.me/${handle}`;
}

// Validates the user-facing fields. Throws a readable Error; returns cleaned values.
export function validateMetadataFields({ name, symbol, description, website, twitter, telegram }) {
  const desc = clean(description);
  if (desc.length > MAX_DESCRIPTION) throw new Error(`The description can be at most ${MAX_DESCRIPTION} characters.`);
  return {
    name: clean(name),
    symbol: clean(symbol),
    description: desc,
    website: normalizeWebsite(website),
    twitter: normalizeTwitter(twitter),
    telegram: normalizeTelegram(telegram),
  };
}

export function buildMetadataJson({ name, symbol, description, website, twitter, telegram }, imageUri) {
  const json = { name, symbol, description };
  if (imageUri) {
    json.image = imageUri;
    json.properties = { files: [{ uri: imageUri, type: "image" }], category: "image" };
  }
  if (website) json.external_url = website;
  const extensions = {};
  if (website) extensions.website = website;
  if (twitter) extensions.twitter = twitter;
  if (telegram) extensions.telegram = telegram;
  if (Object.keys(extensions).length) json.extensions = extensions;
  return json;
}

// Does this token need an off-chain metadata document at all?
export const hasOffchainContent = ({ image, description, website, twitter, telegram }) =>
  Boolean(image || clean(description) || clean(website) || clean(twitter) || clean(telegram));
