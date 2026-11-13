import { equal } from "node:assert/strict";
import { test } from "node:test";
import {
  loginRedirectHref,
  postSignInTarget,
  recordLoginSsoAttempt,
  resolveLoginAutoSso,
  ssoErrorHref,
} from "./login-redirect.ts";
import {
  SSO_ATTEMPT_LOGIN_STORAGE_KEY,
  SSO_ATTEMPT_WINDOW_MS,
  SSO_RETURN_PATH_KEY,
  ssoLoginUrl,
} from "./landing-redirect.ts";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  let store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store = new Map();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

const T0 = 1_700_000_000_000;
const deepLink = "?next=%2Fdashboard%2Fmy-tasks";

test("a deep-link redirect with no session auto-starts SSO once, with the return path", () => {
  const first = resolveLoginAutoSso(deepLink, null, T0);
  equal(first.navigate, ssoLoginUrl());
  equal(first.show, false);
  equal(first.error, null);

  const storage = memoryStorage();
  recordLoginSsoAttempt(storage, "/dashboard/my-tasks", T0);
  equal(
    storage.getItem(SSO_ATTEMPT_LOGIN_STORAGE_KEY),
    String(T0),
  );
  equal(storage.getItem(SSO_RETURN_PATH_KEY), "/dashboard/my-tasks");

  const second = resolveLoginAutoSso(
    deepLink,
    storage.getItem(SSO_ATTEMPT_LOGIN_STORAGE_KEY),
    T0 + SSO_ATTEMPT_WINDOW_MS - 1000,
  );
  equal(second.navigate, null);
  equal(second.show, true);
  equal(second.error, null);
});

test("the return path survives the SSO round trip and is consumed once", () => {
  const storage = memoryStorage();
  recordLoginSsoAttempt(storage, "/dashboard/my-tasks", T0);
  equal(postSignInTarget(storage), "/dashboard/my-tasks");
  equal(storage.getItem(SSO_RETURN_PATH_KEY), null);
  equal(postSignInTarget(storage), "/dashboard");
});

test("a second arrival within the window shows the page, after the window SSO starts again", () => {
  const blocked = resolveLoginAutoSso(
    deepLink,
    String(T0),
    T0 + SSO_ATTEMPT_WINDOW_MS - 1000,
  );
  equal(blocked.navigate, null);
  equal(blocked.show, true);

  const unblocked = resolveLoginAutoSso(
    deepLink,
    String(T0),
    T0 + SSO_ATTEMPT_WINDOW_MS,
  );
  equal(unblocked.navigate, ssoLoginUrl());
  equal(unblocked.show, false);
});

test("a direct /auth/login visit never auto-starts SSO", () => {
  const direct = resolveLoginAutoSso("", null, T0);
  equal(direct.navigate, null);
  equal(direct.show, true);
  equal(direct.error, null);
});

test("an SSO error bounce shows the error and never auto-starts SSO", () => {
  const bounced = resolveLoginAutoSso(
    ssoErrorHref("SSO sign-in failed").slice("/auth/login".length),
    String(T0 - 10),
    T0,
  );
  equal(bounced.navigate, null);
  equal(bounced.show, true);
  equal(bounced.error, "SSO sign-in failed");
});

test("guards redirect to the login page carrying the return path", () => {
  equal(
    loginRedirectHref("/dashboard/my-tasks"),
    "/auth/login?next=%2Fdashboard%2Fmy-tasks",
  );
  equal(loginRedirectHref("/dashboard"), "/auth/login?next=%2Fdashboard");
  equal(loginRedirectHref("/client-portal/invoices"), "/auth/login?next=%2Fclient-portal%2Finvoices");
});

test("guards never carry unsafe or already-present return paths", () => {
  equal(loginRedirectHref("https://evil.example.com"), "/auth/login");
  equal(loginRedirectHref("//evil.example.com"), "/auth/login");
  equal(loginRedirectHref("/\t/evil.example.com"), "/auth/login");
  equal(loginRedirectHref("/\n/evil.example.com"), "/auth/login");
  equal(resolveLoginAutoSso("?next=%2F%09%2Fevil.example.com", null, T0).navigate, null);
  equal(
    loginRedirectHref("/dashboard", "?next=%2Fother"),
    "/auth/login?next=%2Fother",
  );
  equal(
    loginRedirectHref("/dashboard", "?sso=1"),
    "/auth/login?sso=1&next=%2Fdashboard",
  );
});
