/**
 * PO157-R2-B3-1: the client-portal invitation token travels in the URL
 * FRAGMENT (/auth/client-signup#token=...). A browser never sends a fragment
 * to any server, so the token stays out of proxy access logs and Referer
 * headers. The page reads it once, clears it from the address bar, and sends
 * it to the API in the POST body only.
 */

/** Signup page for new invitation emails; the token follows as #token=. */
export const CLIENT_SIGNUP_PATH = "/auth/client-signup";

/** Header pair set on every signup page (see next.config.ts headers()). */
export const CLIENT_SIGNUP_REFERRER_POLICY = { key: "Referrer-Policy", value: "no-referrer" };

/** Route sources that carry an invitation token, new form and old forms. */
export const CLIENT_SIGNUP_HEADER_SOURCES = [
  CLIENT_SIGNUP_PATH,
  `${CLIENT_SIGNUP_PATH}/:token`,
  "/auth/contact-signup/:token",
];

/** next.config.ts headers() entries: no Referer leaves a signup page. */
export function clientSignupHeaders(): Array<{
  source: string;
  headers: Array<{ key: string; value: string }>;
}> {
  return CLIENT_SIGNUP_HEADER_SOURCES.map((source) => ({
    source,
    headers: [CLIENT_SIGNUP_REFERRER_POLICY],
  }));
}

/** Fragment link for a token, used by the old-link redirect. */
export function clientSignupFragmentHref(token: string): string {
  return `${CLIENT_SIGNUP_PATH}#token=${encodeURIComponent(token)}`;
}

/** The token in a location.hash such as "#token=abc", or null. */
export function readFragmentToken(hash: string | null | undefined): string | null {
  const params = new URLSearchParams(String(hash ?? "").replace(/^#/, ""));
  const token = params.get("token");
  return token && token.trim() ? token.trim() : null;
}

type LocationLike = Pick<Location, "hash" | "pathname" | "search">;
type HistoryLike = Pick<History, "replaceState" | "state">;

/**
 * Read the fragment token and clear the fragment from the address bar and the
 * history entry, so it does not linger in anything that reports the page URL.
 */
export function takeFragmentToken(location: LocationLike, history: HistoryLike): string | null {
  const token = readFragmentToken(location.hash);
  if (location.hash) {
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  }
  return token;
}

/** The POST /auth/client-signup body: the token goes here, never in the API URL. */
export function clientSignupRequest(
  token: string,
  data: { password: string; confirmPassword: string },
): { url: string; body: { token: string; password: string; confirmPassword: string } } {
  return {
    url: "/auth/client-signup",
    body: { token, password: data.password, confirmPassword: data.confirmPassword },
  };
}

/**
 * R2-1 (PO-ROUTES-1): the signup POST answers 404 for TWO reasons. The
 * SELF_SIGNUP_DISABLED check (auth.controller.ts) throws a bare
 * NotFoundException whose body message is "Not Found"; an invalid or reused
 * invitation token (auth.service.ts) throws a 404 with the message "Invalid
 * invitation token". A customer with a bad invite link must see the server's
 * error, not "Sign-up is closed". So closed means: status 404 AND the body
 * message is exactly "Not Found". Nothing on that route returns 403, so a 403
 * (or any other 404) is a normal error: the page keeps its error toast with
 * the server's message.
 */
export const SIGNUP_CLOSED_404_MESSAGE = "Not Found";

export function isSignupClosedError(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } } | null)
    ?.response;
  if (response?.status !== 404) {
    return false;
  }
  return response.data?.message === SIGNUP_CLOSED_404_MESSAGE;
}

/** Plain copy for the closed state: no invitation, ask the contact. */
export const SIGNUP_CLOSED_MESSAGE =
  "Sign-up is closed; ask your contact for an invitation";
