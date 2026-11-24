import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { SCRUBBED, scrubBreadcrumb, scrubEvent, scrubTokenUrl } from "./sentry-scrub.ts";

const TOKEN = "inv0a1b2c3d4e5f60718293a4b5c6d7e8f9";
const HOST = "https://projectops.example.com";

test("scrubs a fragment, a query and an old path token", () => {
  equal(
    scrubTokenUrl(`${HOST}/auth/client-signup#token=${TOKEN}`),
    `${HOST}/auth/client-signup#token=${SCRUBBED}`,
  );
  equal(scrubTokenUrl(`${HOST}/x?a=1&token=${TOKEN}&b=2`), `${HOST}/x?a=1&token=${SCRUBBED}&b=2`);
  equal(
    scrubTokenUrl(`${HOST}/auth/client-signup/${TOKEN}?x=1`),
    `${HOST}/auth/client-signup/${SCRUBBED}?x=1`,
  );
  equal(
    scrubTokenUrl(`/auth/contact-signup/${TOKEN}`),
    `/auth/contact-signup/${SCRUBBED}`,
  );
  equal(scrubTokenUrl(`${HOST}/dashboard#tasks`), `${HOST}/dashboard#tasks`);
  equal(scrubTokenUrl(42), 42);
});

test("beforeBreadcrumb: a navigation breadcrumb carries no token", () => {
  const crumb = scrubBreadcrumb({
    category: "navigation",
    data: { from: `/auth/client-signup#token=${TOKEN}`, to: "/auth/client-signup" },
  });
  ok(!JSON.stringify(crumb).includes(TOKEN));
  equal(crumb.data?.to, "/auth/client-signup");
});

test("beforeSend: request url, referer, transaction and breadcrumbs carry no token", () => {
  const event = scrubEvent({
    message: `failed at ${HOST}/auth/client-signup#token=${TOKEN}`,
    transaction: `/auth/client-signup/${TOKEN}`,
    request: {
      url: `${HOST}/auth/client-signup#token=${TOKEN}`,
      headers: { Referer: `${HOST}/auth/client-signup/${TOKEN}`, "User-Agent": "Example" },
    },
    breadcrumbs: [{ data: { url: `${HOST}/auth/client-signup#token=${TOKEN}` } }],
    contexts: { trace: { data: { "http.url": `${HOST}/auth/client-signup#token=${TOKEN}` } } },
  });
  ok(!JSON.stringify(event).includes(TOKEN));
  equal(event.request?.url, `${HOST}/auth/client-signup#token=${SCRUBBED}`);
  equal(event.request?.headers?.["User-Agent"], "Example");
});
