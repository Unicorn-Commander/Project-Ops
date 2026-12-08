import { deepEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  CLIENT_SIGNUP_PATH,
  clientSignupFragmentHref,
  clientSignupHeaders,
  clientSignupRequest,
  isSignupClosedError,
  readFragmentToken,
  SIGNUP_CLOSED_MESSAGE,
  takeFragmentToken,
} from "./client-signup-token.ts";

const TOKEN = "inv0a1b2c3d4e5f60718293a4b5c6d7e8f9";
const passwords = { password: "example-password", confirmPassword: "example-password" };

test("reads the token from the fragment only", () => {
  equal(readFragmentToken(`#token=${TOKEN}`), TOKEN);
  equal(readFragmentToken(`token=${TOKEN}`), TOKEN);
  equal(readFragmentToken(""), null);
  equal(readFragmentToken("#token="), null);
  equal(readFragmentToken(undefined), null);
});

test("the page posts the fragment token in the body and clears the hash", () => {
  const calls: unknown[][] = [];
  const location = { hash: `#token=${TOKEN}`, pathname: CLIENT_SIGNUP_PATH, search: "" };
  const history = {
    state: { k: 1 },
    replaceState: (...args: unknown[]) => void calls.push(args),
  };
  const token = takeFragmentToken(location, history as unknown as History);
  equal(token, TOKEN);
  deepEqual(calls, [[{ k: 1 }, "", CLIENT_SIGNUP_PATH]]);
  const req = clientSignupRequest(token!, passwords);
  equal(req.url, "/auth/client-signup");
  ok(!req.url.includes(TOKEN));
  deepEqual(req.body, { token: TOKEN, ...passwords });
});

test("no fragment: nothing to clear, no token", () => {
  let called = false;
  const history = { state: null, replaceState: () => void (called = true) };
  equal(
    takeFragmentToken({ hash: "", pathname: CLIENT_SIGNUP_PATH, search: "" }, history as unknown as History),
    null,
  );
  equal(called, false);
});

test("the old path route still posts its token in the body, not the API URL", () => {
  const req = clientSignupRequest(TOKEN, passwords);
  ok(!req.url.includes(TOKEN));
  equal(req.body.token, TOKEN);
});

test("old contact-signup links redirect to the fragment form", () => {
  const href = clientSignupFragmentHref(TOKEN);
  equal(href, `${CLIENT_SIGNUP_PATH}#token=${TOKEN}`);
  const url = new URL(href, "https://portal.example.com");
  ok(!url.pathname.includes(TOKEN));
  equal(url.search, "");
});

test("R2-1: closed is 404 whose message is exactly the disabled-flag answer", () => {
  const err = (status: number, message?: string) => ({
    response: { status, ...(message !== undefined ? { data: { message } } : {}) },
  });
  // The SELF_SIGNUP_DISABLED check throws a bare NotFoundException: body
  // message "Not Found".
  equal(isSignupClosedError(err(404, "Not Found")), true, "disabled flag 404 is closed");
  // A bad or reused invitation token 404s with its own message: NOT closed,
  // the page keeps the error toast with the server's message.
  equal(
    isSignupClosedError(err(404, "Invalid invitation token")),
    false,
    "invalid token 404 is not the closed state",
  );
  // No 403 is returned by this route; any 403 is a normal error.
  equal(isSignupClosedError(err(403, "Not Found")), false, "403 is not closed");
  equal(isSignupClosedError(err(403)), false, "bare 403 is not closed");
  equal(isSignupClosedError(err(410, "Invitation has expired")), false, "expired invitation is not closed");
  equal(isSignupClosedError(err(400, "Not Found")), false, "400 is not closed");
  equal(isSignupClosedError(err(500, "Not Found")), false, "500 is not closed");
  equal(isSignupClosedError(new Error("network down")), false, "no response at all");
  equal(isSignupClosedError(undefined), false);
  ok(SIGNUP_CLOSED_MESSAGE.includes("Sign-up is closed"));
  ok(SIGNUP_CLOSED_MESSAGE.includes("ask your contact for an invitation"));
});

test("every signup route sends Referrer-Policy: no-referrer", () => {
  const entries = clientSignupHeaders();
  deepEqual(
    entries.map((e) => e.source),
    ["/auth/client-signup", "/auth/client-signup/:token", "/auth/contact-signup/:token"],
  );
  for (const e of entries) {
    deepEqual(e.headers, [{ key: "Referrer-Policy", value: "no-referrer" }]);
  }
});
