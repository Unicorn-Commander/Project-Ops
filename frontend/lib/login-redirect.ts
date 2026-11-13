"use client";

import {
  APP_DEFAULT_ROUTE,
  SSO_ATTEMPT_LOGIN_STORAGE_KEY,
  SSO_RETURN_PATH_KEY,
  isSafeReturnPath,
  isSsoAttemptBlocked,
  ssoLoginUrl,
} from "@/lib/landing-redirect";

const LOGIN_RETURN_PARAM = "next";
const SSO_ERROR_PARAM = "sso_error";

/**
 * A protected deep link bounces a signed-out visitor to /auth/login carrying
 * the return path as `?next=<path>`; without this the visitor would have to
 * sign in and then be sent to the dashboard, losing the screen they wanted.
 * The param name is shared by the guards that redirect here and the login
 * page that auto-starts SSO.
 */
export function loginRedirectHref(pathname: string, search = ""): string {
  const base = "/auth/login";
  if (!isSafeReturnPath(pathname)) return base;
  const params = new URLSearchParams(search);
  if (!params.get(LOGIN_RETURN_PARAM)) {
    params.set(LOGIN_RETURN_PARAM, pathname);
  }
  return `${base}?${params.toString()}`;
}

/**
 * Decide what the login page should do on mount. Runs once per mount: when the
 * page was reached by a deep-link redirect (a safe `next` param, no SSO error)
 * and no automatic attempt was started within the 2-minute window, it stashes
 * the return path (so the post-sign-in redirect can land on it) and navigates
 * to the same SSO target the "Sign in with SSO" button uses. A second arrival
 * within the window, a direct /auth/login visit, or an SSO error bounce back
 * all fall through to `show` and the visitor sees the page as before.
 */
export function resolveLoginAutoSso(
  search: string,
  attemptRaw: string | null,
  now: number,
): { navigate: string | null; show: boolean; error: string | null } {
  const params = new URLSearchParams(search);
  const ssoError = params.get(SSO_ERROR_PARAM);
  if (ssoError) {
    return { navigate: null, show: true, error: ssoError };
  }
  const next = params.get(LOGIN_RETURN_PARAM);
  if (!isSafeReturnPath(next)) {
    return { navigate: null, show: true, error: null };
  }
  if (isSsoAttemptBlocked(attemptRaw, now)) {
    return { navigate: null, show: true, error: null };
  }
  return { navigate: ssoLoginUrl(), show: false, error: null };
}

/**
 * The screen a signed-in visitor who just completed SSO should land on: the
 * deep-link return path stashed by the login page's automatic SSO start, or
 * the dashboard when there is none. The login page (after a local sign-in)
 * and the SSO callback (after a Keycloak round trip) both route through here
 * so the post-sign-in target has one source of truth.
 */
export function postSignInTarget(
  sessionStorage: Storage | undefined,
): string {
  const stored = sessionStorage?.getItem(SSO_RETURN_PATH_KEY);
  sessionStorage?.removeItem(SSO_RETURN_PATH_KEY);
  return isSafeReturnPath(stored) ? stored : APP_DEFAULT_ROUTE;
}

/**
 * The login-page target for a bounced SSO attempt: it carries the error so
 * the login page shows it and, per the one-automatic-attempt rule, never
 * starts SSO automatically again from this URL.
 */
export function ssoErrorHref(message: string): string {
  const params = new URLSearchParams();
  params.set(SSO_ERROR_PARAM, message);
  return `/auth/login?${params.toString()}`;
}

/** Record an automatic SSO start and stash the return path for sign-in. */
export function recordLoginSsoAttempt(
  sessionStorage: Storage,
  returnPath: string,
  now: number,
): void {
  sessionStorage.setItem(SSO_ATTEMPT_LOGIN_STORAGE_KEY, String(now));
  if (isSafeReturnPath(returnPath)) {
    sessionStorage.setItem(SSO_RETURN_PATH_KEY, returnPath);
  }
}
