import { equal, ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SCRUBBED,
  scrubBreadcrumb,
  scrubEvent,
  scrubTokenUrl,
  sentryScrubHooks,
} from "./sentry-scrub.ts";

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

test("PO157-R4-P3-1: the shared hooks scrub a server event for an old path link", () => {
  const event = sentryScrubHooks.beforeSend({
    transaction: `GET /auth/client-signup/${TOKEN}`,
    request: { url: `${HOST}/auth/client-signup/${TOKEN}`, headers: {} },
    breadcrumbs: [{ data: { url: `${HOST}/auth/contact-signup/${TOKEN}` } }],
  });
  ok(!JSON.stringify(event).includes(TOKEN));
  const tx = sentryScrubHooks.beforeSendTransaction({
    request: { url: `/auth/contact-signup/${TOKEN}` },
  });
  ok(!JSON.stringify(tx).includes(TOKEN));
  const crumb = sentryScrubHooks.beforeBreadcrumb({
    data: { url: `/auth/client-signup/${TOKEN}` },
  });
  ok(!JSON.stringify(crumb).includes(TOKEN));
});

test("PO157-R4-P3-1: browser, Node and Edge Sentry.init all spread the scrub hooks", () => {
  const root = new URL("../", import.meta.url);
  // Turbopack only loads the browser init from instrumentation-client.ts.
  ok(!existsSync(new URL("sentry.client.config.ts", root)));
  const files = ["instrumentation-client.ts", "sentry.server.config.ts", "sentry.edge.config.ts"];
  for (const file of files) {
    const source = readFileSync(new URL(file, root), "utf8");
    ok(source.includes('import { sentryScrubHooks } from "./lib/sentry-scrub";'), file);
    ok(/Sentry\.init\(\{[\s\S]*\.\.\.sentryScrubHooks,[\s\S]*\}\);/.test(source), file);
  }
});
