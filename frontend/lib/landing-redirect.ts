/** The app's default screen for a signed-in visitor. */
export const APP_DEFAULT_ROUTE = "/dashboard";

export interface LandingSession {
  /** True when a session token is present (localStorage `access_token`). */
  hasToken: boolean;
  /** True when a user profile is present (localStorage `user`). */
  hasUser: boolean;
}

/**
 * Decide where a request to the site root should land.
 *
 * A signed-in visitor (valid session: token + user) skips the marketing page
 * and goes straight to the app's default screen. A signed-out visitor gets
 * `null` and sees the marketing page unchanged. Only the root is redirected:
 * any deep link (for example `/dashboard/my-tasks`) returns `null` so it opens
 * the screen it names instead of being bounced to the dashboard.
 */
export function resolveLandingTarget(
  pathname: string,
  session: LandingSession,
): string | null {
  if (pathname !== "/") return null;
  if (session.hasToken && session.hasUser) return APP_DEFAULT_ROUTE;
  return null;
}
