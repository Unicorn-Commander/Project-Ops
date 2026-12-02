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

// PO-LOGLEAK-1 (PO-LL-1): a presigned MinIO/S3 upload URL must not ship its
// signature, credential or security token to the error tracker.
const PRESIGNED =
  `${HOST}/uploads/doc-1.pdf` +
  "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
  "&X-Amz-Credential=AKIA0000000000000000%2F20261201%2Fus-east-1%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20261201T120000Z" +
  "&X-Amz-Expires=900" +
  "&X-Amz-Security-Token=sessiontokenvalue" +
  "&X-Amz-Signature=0a1b2c3d4e5f" +
  "&signature=legacy-signature-value" +
  "&sig=legacy-sig-value" +
  "&response-content-disposition=inline";
const PRESIGNED_SECRETS = [
  "AKIA0000000000000000",
  "sessiontokenvalue",
  "0a1b2c3d4e5f",
  "legacy-signature-value",
  "legacy-sig-value",
];

test("PO-LL-1: every X-Amz-*, signature= and sig= value is masked, names kept", () => {
  const scrubbed = scrubTokenUrl(PRESIGNED);
  for (const secret of PRESIGNED_SECRETS) ok(!scrubbed.includes(secret), secret);
  ok(scrubbed.includes("X-Amz-Signature=" + SCRUBBED));
  ok(scrubbed.includes("X-Amz-Credential=" + SCRUBBED));
  ok(scrubbed.includes("X-Amz-Security-Token=" + SCRUBBED));
  ok(scrubbed.includes("signature=" + SCRUBBED));
  ok(scrubbed.includes("sig=" + SCRUBBED));
  // Every X-Amz-* value is masked; the path and non-Amz params survive.
  ok(scrubbed.includes(`${HOST}/uploads/doc-1.pdf`));
  ok(scrubbed.includes("X-Amz-Date=" + SCRUBBED));
  ok(scrubbed.includes("response-content-disposition=inline"));
  // A param merely ending in a secret name must not be hit.
  equal(scrubTokenUrl(`${HOST}/x?design=1&assign=2`), `${HOST}/x?design=1&assign=2`);
});

test("PO-LL-1: breadcrumb urls, event request urls and messages carry no presigned secret", () => {
  const crumb = scrubBreadcrumb({ category: "xhr", data: { url: PRESIGNED } });
  ok(!JSON.stringify(crumb).includes("0a1b2c3d4e5f"));
  const event = scrubEvent({
    message: `upload failed at ${PRESIGNED}`,
    request: { url: PRESIGNED, headers: {} },
    breadcrumbs: [{ data: { url: PRESIGNED } }],
  });
  const json = JSON.stringify(event);
  for (const secret of PRESIGNED_SECRETS) ok(!json.includes(secret), secret);
  ok(json.includes(SCRUBBED));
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

test("PO-157-G-1: span data and description carry no token, names kept", () => {
  const event = scrubEvent({
    spans: [
      {
        description: `GET ${HOST}/auth/client-signup/${TOKEN}`,
        data: {
          "http.url": `${HOST}/auth/client-signup/${TOKEN}`,
          "http.target": `${HOST}/auth/client-signup/${TOKEN}`,
          url: `${HOST}/auth/client-signup/${TOKEN}`,
        },
      },
      null,
      { data: {} },
    ],
    contexts: { trace: { data: { "http.target": `${HOST}/auth/client-signup/${TOKEN}` } } },
  });
  const json = JSON.stringify(event);
  ok(!json.includes(TOKEN));
  ok(json.includes(SCRUBBED));
  // Parameter NAMES are kept so the span still says which URL was hit.
  ok(json.includes("http.target"));
  ok(json.includes("http.url"));
});

test("PO-157-G-1 r2: EVERY span.data string is scrubbed, not an allow-list of keys", () => {
  const withToken = `${HOST}/auth/client-signup?token=${TOKEN}`;
  const event = scrubEvent({
    spans: [
      {
        description: `navigate to ${withToken}`,
        data: {
          // The exact keys the reviewer named, each carrying ?token=.
          "url.full": withToken,
          "url.query": `token=${TOKEN}`,
          "http.query": `token=${TOKEN}`,
          "http.fragment": `token=${TOKEN}`,
          // The keys covered before the r2 allow-list, kept working.
          "http.url": withToken,
          "http.target": withToken,
          url: withToken,
          // A key the allow-list never named: must ALSO be scrubbed now.
          "custom.url": withToken,
          // Non-string values are left untouched.
          "http.status_code": 200,
          "duration": 12.5,
          "flag": true,
        },
      },
    ],
  });
  const json = JSON.stringify(event);
  ok(!json.includes(TOKEN), "no token in span data or description");
  // Every string key that carried the token is scrubbed; names kept.
  ok(json.includes(`"url.full":"${HOST}/auth/client-signup?token=${SCRUBBED}"`));
  ok(json.includes(`"url.query":"token=${SCRUBBED}"`));
  ok(json.includes(`"http.query":"token=${SCRUBBED}"`));
  ok(json.includes(`"http.fragment":"token=${SCRUBBED}"`));
  ok(json.includes(`"custom.url":"${HOST}/auth/client-signup?token=${SCRUBBED}"`));
  ok(json.includes(`"description":"navigate to ${HOST}/auth/client-signup?token=${SCRUBBED}"`));
  // Non-string values survive untouched.
  ok(json.includes(`"http.status_code":200`));
  ok(json.includes(`"duration":12.5`));
  ok(json.includes(`"flag":true`));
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
