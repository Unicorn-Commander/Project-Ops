import { createHash } from 'crypto';
import * as cookie from 'cookie';
import {
  KEYCLOAK_STATE_COOKIE,
  KeycloakStateStore,
  makeFreshStateCookie,
  verifyStateCookie,
} from './keycloak-state';

const SECRET = 'fictional-test-secret-0123456789abcdef';
/** A 43-char base64url PKCE S256 verifier, as passport-oauth2 generates. */
const VERIFIER_43 = 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cA0dF3gH6jK9mN5pQ';

/** Extract the decoded cookie value from a Set-Cookie header value. */
function rawOf(setCookie: string): string {
  const eq = setCookie.indexOf('=');
  const semi = setCookie.indexOf(';');
  return decodeURIComponent((semi === -1 ? setCookie : setCookie.slice(0, semi)).slice(eq + 1));
}

/** Build a verify-leg req: cookie header + the req.cookies Nest's parser fills. */
function reqWith(cookieRaw: string | undefined): any {
  const headers: Record<string, string> = {};
  if (cookieRaw) {
    headers.cookie = `${KEYCLOAK_STATE_COOKIE}=${encodeURIComponent(cookieRaw)}`;
  }
  return { headers, cookies: cookie.parse(headers.cookie ?? ''), res: resStub() };
}

function resStub(): { appendHeader: jest.Mock; setCookies: string[] } {
  const setCookies: string[] = [];
  return {
    appendHeader: jest.fn((name: string, value: string) => {
      if (name === 'Set-Cookie') setCookies.push(value);
    }),
    setCookies,
  };
}

describe('KeycloakStateStore (PO-SSO-1)', () => {
  it('store sets a __Host- signed state cookie with the mandated attributes', () => {
    const store = new KeycloakStateStore(SECRET);
    const res = resStub();
    const req = { headers: {}, res };

    let handle = '';
    store.store(req, VERIFIER_43, undefined, {}, (err: any, state: string) => {
      expect(err).toBeNull();
      handle = state;
    });

    expect(handle).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(res.setCookies).toHaveLength(1);
    const parts = res.setCookies[0].split(';').map((p) => p.trim());
    expect(parts[0]).toMatch(new RegExp(`^${KEYCLOAK_STATE_COOKIE}=`));
    expect(parts).toContain('HttpOnly');
    expect(parts).toContain('Secure');
    expect(parts).toContain('SameSite=Lax');
    expect(parts).toContain('Path=/');
    expect(parts.some((p) => p.toLowerCase().startsWith('domain='))).toBe(false);
    expect(parts).toContain('Max-Age=600');

    // The cookie value is a signed 4-part token.
    const raw = decodeURIComponent(res.setCookies[0].split(';')[0].split('=').slice(1).join('='));
    expect(raw.split(':')).toHaveLength(4);
  });

  it('store fails closed when the response cannot take a Set-Cookie header', () => {
    const store = new KeycloakStateStore(SECRET);
    let err: any = null;
    store.store({}, VERIFIER_43, undefined, {}, (e: any) => {
      err = e;
    });
    expect(err).toBeInstanceOf(Error);
  });

  it('store fails closed when passport hands over no verifier', () => {
    const store = new KeycloakStateStore(SECRET);
    let err: any = null;
    store.store({ res: resStub() }, undefined, undefined, {}, (e: any) => {
      err = e;
    });
    expect(err).toBeInstanceOf(Error);
  });

  it('verify returns the S256 verifier for a fresh callback (normal login)', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);

    const verifyReq = reqWith(rawOf(fresh.setCookie));
    let ok: any;
    let info: any;
    store.verify(verifyReq, fresh.handle, (e: any, o: any, i: any) => {
      ok = o;
      info = i;
    });

    expect(ok).toBe(fresh.verifier);
    expect(info).toBe(fresh.handle);
    // The verifier is the pre-image of the S256 code challenge.
    const challenge = createHash('sha256').update(fresh.verifier).digest('base64url');
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The cookie is cleared on a consumed callback (single use).
    expect(verifyReq.res.setCookies[0]).toContain('Max-Age=0');
  });

  it('verify refuses a replayed state (second callback with the same cookie+state)', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);
    const raw = rawOf(fresh.setCookie);
    const makeReq = () => reqWith(raw);

    let first: any;
    store.verify(makeReq(), fresh.handle, (_e: any, o: any) => (first = o));
    expect(first).toBe(fresh.verifier);

    let second: any;
    let secondInfo: any;
    store.verify(makeReq(), fresh.handle, (_e: any, o: any, i: any) => {
      second = o;
      secondInfo = i;
    });
    expect(second).toBe(false);
    expect(secondInfo.message).toMatch(/Invalid authorization request state/);
  });

  it('verify refuses a missing cookie', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);
    let ok: any;
    let info: any;
    store.verify(reqWith(undefined), fresh.handle, (_e: any, o: any, i: any) => {
      ok = o;
      info = i;
    });
    expect(ok).toBe(false);
    expect(info.message).toMatch(/Unable to verify authorization request state/);
  });

  it('verify refuses a missing state param', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);
    const raw = rawOf(fresh.setCookie);
    let ok: any;
    store.verify(reqWith(raw), undefined, (_e: any, o: any) => (ok = o));
    expect(ok).toBe(false);
  });

  it('verify refuses a foreign state (valid cookie, state param that was never issued)', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);
    const raw = rawOf(fresh.setCookie);
    const foreign = 'A'.repeat(22);
    let ok: any;
    let info: any;
    store.verify(reqWith(raw), foreign, (_e: any, o: any, i: any) => {
      ok = o;
      info = i;
    });
    expect(ok).toBe(false);
    expect(info.message).toMatch(/Invalid authorization request state/);
    // The foreign-state refusal must not consume the real handle: the
    // legitimate callback still works (no cross-request replay confusion).
    let legit: any;
    store.verify(reqWith(raw), fresh.handle, (_e: any, o: any) => (legit = o));
    expect(legit).toBe(fresh.verifier);
  });

  it('verify refuses a tampered cookie (signature does not verify)', () => {
    const store = new KeycloakStateStore(SECRET);
    const fresh = makeFreshStateCookie(SECRET);
    const [handle, verifier, exp, sig] = rawOf(fresh.setCookie).split(':');
    const tampered = [handle, verifier, exp, sig.replace(/.$/, sig.endsWith('A') ? 'B' : 'A')].join(
      ':',
    );
    let ok: any;
    store.verify(reqWith(tampered), fresh.handle, (_e: any, o: any) => (ok = o));
    expect(ok).toBe(false);
  });

  it('verify refuses a cookie signed by a different app secret', () => {
    const store = new KeycloakStateStore(SECRET);
    const foreign = makeFreshStateCookie('a-different-fictional-secret-0123456789abcdef');
    const raw = rawOf(foreign.setCookie);
    let ok: any;
    store.verify(reqWith(raw), foreign.handle, (_e: any, o: any) => (ok = o));
    expect(ok).toBe(false);
  });

  it('verifyStateCookie refuses an expired cookie', () => {
    const fresh = makeFreshStateCookie(SECRET);
    const [handle, verifier, exp, sig] = rawOf(fresh.setCookie).split(':');
    const raw = [handle, verifier, exp, sig].join(':');
    expect(verifyStateCookie(SECRET, raw)).not.toBeNull();
    // Clock 601 s past issue: past the 600 s expiry.
    const expiredNow = () => (Date.now() / 1000 + 601) * 1000;
    expect(verifyStateCookie(SECRET, raw, expiredNow)).toBeNull();
  });

  it('verifyStateCookie refuses malformed shapes', () => {
    expect(verifyStateCookie(SECRET, undefined)).toBeNull();
    expect(verifyStateCookie(SECRET, '')).toBeNull();
    expect(verifyStateCookie(SECRET, 'no-colons')).toBeNull();
    const fresh = makeFreshStateCookie(SECRET);
    const [handle, verifier, exp, sig] = rawOf(fresh.setCookie).split(':');
    expect(verifyStateCookie(SECRET, [handle, verifier, exp].join(':'))).toBeNull();
    expect(verifyStateCookie(SECRET, [handle, verifier, exp, sig, 'extra'].join(':'))).toBeNull();
    // Short handle / verifier fail the shape check even with a valid sig.
    expect(verifyStateCookie(SECRET, ['abc', verifier, exp, sig].join(':'))).toBeNull();
  });

  it('cookie.parse round-trips the cookie under its __Host- name', () => {
    const fresh = makeFreshStateCookie(SECRET);
    const parsed = cookie.parse(`${KEYCLOAK_STATE_COOKIE}=${fresh.setCookie.split(';')[0]}`);
    expect(parsed[KEYCLOAK_STATE_COOKIE]).toBeTruthy();
  });
});
