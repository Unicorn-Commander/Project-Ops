// The "Request an invitation" target on the login page, per deployment profile:
// - hosted (a NEXT_PUBLIC_SITE_URL is baked in at build time): the storefront
//   sign-up. There is no dedicated storefront env yet, so the storefront origin
//   is the configured site origin (the only configured public URL this repo
//   carries, e.g. https://projectops.unicorncommander.ai) with /signup; set
//   NEXT_PUBLIC_STOREFRONT_SIGNUP_URL to a full URL to override.
// - self-host (no configured site URL): no storefront exists on this host, so
//   the link must not be rendered as a link — the copy says who can invite.
// Both cases resolve to null when there is nothing safe to point at, in which
// case the caller falls back to plain guidance text.

function cleanUrl(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  if (!v) return undefined;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

/** Hosted deployment marker: the public site origin was configured at build. */
export const IS_HOSTED_PROFILE = Boolean(
  (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim(),
);

/** Storefront sign-up URL, or null when this profile has no storefront. */
export function invitationLinkHref(): string | null {
  if (process.env.NEXT_PUBLIC_AUTH_MODE === "local") return null;
  const explicit = cleanUrl(process.env.NEXT_PUBLIC_STOREFRONT_SIGNUP_URL);
  if (explicit) return explicit;
  const siteRaw = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  if (!siteRaw) return null;
  try {
    return new URL(siteRaw).origin + "/signup";
  } catch {
    return null;
  }
}
