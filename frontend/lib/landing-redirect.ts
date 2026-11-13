/** The app's default screen for a signed-in visitor. */
export const APP_DEFAULT_ROUTE = "/dashboard";

/**
 * The single source of truth for the "Sign in with SSO" target. It is the
 * backend Keycloak entry point; a visitor with a live Keycloak session is
 * signed in silently and lands back on the app. The login page and the
 * automatic SSO redirect both build the URL here so there is never a second
 * hard-coded copy to drift out of sync.
 */
export function ssoLoginUrl(): string {
  const base = process.env.NEXT_PUBLIC_API_URL || "/api/v1";
  return `${base}/auth/keycloak`;
}

/**
 * sessionStorage marker name. Set once per tab the first time we start an
 * automatic SSO attempt, so a visitor who bounces back still signed out is not
 * looped back into Keycloak again in the same tab.
 */
export const SSO_ATTEMPT_STORAGE_KEY = "po_sso_attempted";

export interface LandingSession {
  /** True when a session token is present (localStorage `access_token`). */
  hasToken: boolean;
  /** True when a user profile is present (localStorage `user`). */
  hasUser: boolean;
}

export interface LandingSso {
  /** True when the URL carries `sso=1` (for example `/?sso=1`). */
  requested: boolean;
  /** True when this tab already tried an automatic SSO sign-in. */
  attempted: boolean;
}

/**
 * Decide where a request to the site root should land.
 *
 * A signed-in visitor (valid session: token + user) skips the marketing page
 * and goes straight to the app's default screen. A signed-out visitor gets
 * `null` and sees the marketing page unchanged. Only the root is redirected:
 * any deep link (for example `/dashboard/my-tasks`) returns `null` so it opens
 * the screen it names instead of being bounced to the dashboard.
 *
 * SSO entry (`sso`): a first-time visitor arriving from the Ops-Center Apps
 * tile has no local session, so the redirect above never fires and they would
 * otherwise see the marketing page. When the URL carries `sso=1` and there is
 * no session, we send them straight to the SSO sign-in target. To avoid a
 * loop, at most one automatic attempt is made per tab: once `attempted` is
 * true the request is ignored and the visitor sees the page as before. A
 * signed-in visitor ignores `sso=1` entirely and keeps the redirect above.
 */
export function resolveLandingTarget(
  pathname: string,
  session: LandingSession,
  sso?: LandingSso,
): string | null {
  if (session.hasToken && session.hasUser) {
    return pathname === "/" ? APP_DEFAULT_ROUTE : null;
  }
  if (sso?.requested && !sso.attempted) {
    return ssoLoginUrl();
  }
  return null;
}
