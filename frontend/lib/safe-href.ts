/**
 * PO-HTML-2: safe outbound links.
 *
 * React 19's href sanitization blocks `javascript:` but NOT `data:`, so a
 * data: URL in an <a href> still navigates (and can execute). Every outbound
 * link built from stored/user data must pass through {@link safeExternalHref}:
 * only absolute http/https URLs are allowed; anything else (data:, javascript:,
 * a bare path, an empty string) returns null so the caller renders no anchor.
 */
export function safeExternalHref(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return trimmed;
    }
  } catch {
    // Not an absolute URL (relative path, bare word, scheme we don't accept).
  }
  return null;
}
