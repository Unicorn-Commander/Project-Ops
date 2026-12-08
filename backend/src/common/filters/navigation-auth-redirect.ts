import type { Request, Response } from 'express';
import { KEYCLOAK_STATE_COOKIE } from '../../auth/strategies/keycloak-state';

/** PO-AUTH-RAW401-1: cookies a refused sign-in navigation must not leave behind. */
const SESSION_COOKIES = [KEYCLOAK_STATE_COOKIE, 'po_session'];

export const SESSION_INVALID_MESSAGE = 'Your session is no longer valid. Please sign in again.';

/**
 * True for a top-level browser navigation (address bar, link, window.open,
 * redirect), false for fetch/XHR and for any client that sends credentials in
 * the Authorization header (API clients, PATs, MCP). Browsers cannot add an
 * Authorization header to a navigation, so its presence means an API caller.
 * Fetch-metadata headers decide when present; the Accept header is the
 * fallback for old browsers.
 */
export function isBrowserNavigation(req: Pick<Request, 'method' | 'headers'>): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const h = req.headers ?? {};
  if (h.authorization) return false;
  if (String(h['x-requested-with'] ?? '').toLowerCase() === 'xmlhttprequest') return false;
  const mode = h['sec-fetch-mode'];
  if (typeof mode === 'string') {
    return mode === 'navigate' && h['sec-fetch-dest'] !== 'iframe';
  }
  const accept = String(h.accept ?? '');
  return accept.startsWith('text/html') || accept.includes(',text/html');
}

/** Redirect a refused navigation to the front-end sign-in page and clear stale cookies. */
export function redirectNavigationToSignIn(req: Request, res: Response, frontendUrl: string): void {
  const sent = String(req.headers?.cookie ?? '');
  for (const name of SESSION_COOKIES) {
    if (!new RegExp(`(?:^|;\\s*)${name}=`).test(sent)) continue;
    const host = name.startsWith('__Host-');
    res.append(
      'Set-Cookie',
      `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax${host ? '; Secure' : ''}`,
    );
  }
  // sso_error keeps the login page from auto-starting SSO again (no loop).
  const target = `${frontendUrl.replace(/\/$/, '')}/auth/login?sso_error=${encodeURIComponent(SESSION_INVALID_MESSAGE)}`;
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, target);
}
