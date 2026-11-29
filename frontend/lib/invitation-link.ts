// The "Request an invitation" target on the login page.
//
// A link is shown ONLY when an operator configures NEXT_PUBLIC_STOREFRONT_SIGNUP_URL
// with an absolute https URL; that value is used exactly as set. There is no
// guessing from any other variable: this app's own origin (NEXT_PUBLIC_SITE_URL)
// has no /signup route, so deriving a sign-up URL from it would point at a dead
// page. When the variable is unset or not a valid absolute https URL, no link is
// rendered and the login page shows plain guidance to ask a workspace admin.

/** Storefront sign-up URL, or null when none is configured for this build. */
export function invitationLinkHref(): string | null {
  const raw = (process.env.NEXT_PUBLIC_STOREFRONT_SIGNUP_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    return raw;
  } catch {
    return null;
  }
}
