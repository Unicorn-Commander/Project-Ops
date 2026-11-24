/**
 * The only way a URL that came from the API or from storage may reach an
 * `href`. Returns the normalized URL when it is an absolute http(s) URL, and
 * null for everything else (javascript:, data:, vbscript:, blob:, file:,
 * relative or malformed values), so a caller renders no link at all instead
 * of a link that runs script in the app's origin when clicked.
 */
export function safeExternalHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    // No base: a relative value is not an external link and is refused.
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!parsed.hostname) return null;
  return parsed.href;
}
