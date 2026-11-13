/** The app's default screen for a signed-in visitor. */
export const APP_DEFAULT_ROUTE = "/dashboard";

/**
 * The single source of truth for the "Sign in with SSO" target. It is the
 * backend Keycloak entry point; a visitor with a live Keycloak session is
 * signed in silently and lands back on the app. The login page and the
 * automatic SSO redirects both build the URL here so there is never a second
 * hard-coded copy to drift out of sync.
 */
export function ssoLoginUrl(): string {
  const base = process.env.NEXT_PUBLIC_API_URL || "/api/v1";
  return `${base}/auth/keycloak`;
}

/**
 * The screen a deep-link visitor is heading to. The backend SSO entry point
 * cannot carry a return target (see #86), so after SSO succeeds the app can
 * only send the visitor back here; we therefore stash the return path in
 * sessionStorage so the post-sign-in redirect lands on the requested screen
 * instead of the dashboard.
 */
export const SSO_RETURN_PATH_KEY = "po_sso_return_path";

/** A return path is a same-site absolute path, e.g. `/dashboard/my-tasks`. */
export function isSafeReturnPath(
  value: string | null | undefined,
): value is string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    return false;
  }
  // Browsers drop tab/newline from URLs, so "/\t/evil.com" would become
  // the protocol-relative "//evil.com": reject every control character.
  return !value.includes("\\") && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * sessionStorage marker names. Each automatic SSO entry point records the
 * timestamp of its last attempt; a new automatic start is only allowed once
 * the marker is absent or older than SSO_ATTEMPT_WINDOW_MS. The window (and
 * not a "once per tab" flag) is what caps it at one automatic attempt: a
 * second arrival within the window sees the page, after the window a fresh
 * attempt is allowed. The marker is set on the attempt itself, never cleared
 * on page load.
 */
export const SSO_ATTEMPT_STORAGE_KEY = "po_sso_attempted";
export const SSO_ATTEMPT_LOGIN_STORAGE_KEY = "po_sso_attempted_login";
export const SSO_ATTEMPT_WINDOW_MS = 2 * 60 * 1000;

/** True when `raw` holds a timestamp still inside the 2-minute window. */
export function isSsoAttemptBlocked(
  raw: string | null,
  now: number,
): boolean {
  if (raw === null) return false;
  const ts = Number(raw);
  if (!Number.isFinite(ts)) return false;
  return now - ts < SSO_ATTEMPT_WINDOW_MS;
}

export interface LandingSession {
  /** True when a session token is present (localStorage `access_token`). */
  hasToken: boolean;
  /** True when a user profile is present (localStorage `user`). */
  hasUser: boolean;
}

export interface LandingSso {
  /** True when the URL carries `sso=1` (for example `/?sso=1`). */
  requested: boolean;
  /** True when an automatic SSO sign-in was started within the window. */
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

export interface LoginAutoSsoInput {
  /**
   * True when the login page was reached because a protected deep link
   * bounced the visitor there while carrying its return path in the URL
   * (for example `/auth/login?next=/dashboard/my-tasks`). A visitor who
   * typed or bookmarked `/auth/login` has no return path and must see the
   * page exactly as before.
   */
  hasReturnPath: boolean;
  /** True when Keycloak bounced the visitor back with an SSO error. */
  hasSsoError: boolean;
  /** True when an automatic attempt was started within the last 2 minutes. */
  attemptedWithinWindow: boolean;
}

/**
 * Decide whether the login page should start SSO automatically.
 *
 * A deep-link visitor is already signed in to Unicorn Commander, so the extra
 * "Sign in with SSO" screen is pure friction: when the login page was reached
 * by a redirect that carries the return path, and there is no SSO error
 * bouncing back, and no automatic attempt was started within the 2-minute
 * window, the page starts the existing SSO flow at once. The window (checked
 * by the caller via isSsoAttemptBlocked) is what guarantees exactly one
 * automatic attempt: a second arrival within the window falls through to the
 * normal login page.
 */
export function shouldAutoStartLoginSso(input: LoginAutoSsoInput): boolean {
  return (
    input.hasReturnPath &&
    !input.hasSsoError &&
    !input.attemptedWithinWindow
  );
}
