import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The app's lib modules import each other extension-less; teach Node's
// built-in TS stripping about that so the REAL module chain loads here.
register(new URL("./ts-ext-resolve.mjs", import.meta.url));

const { api } = await import("./api.ts");
const { clientRequestParams, initialClientPick } = await import("./client-filter.ts");
const { getTimeEntries } = await import("./time-tracking-api.ts");

// PO-PICK-FU-F13: the client pick must reach the OUTGOING request. The old
// lib test only covered a helper nothing called; this one runs the real
// picker pipeline — the provider's synchronous seed (initialClientPick), the
// page's param builder (clientRequestParams) and the real API wrapper the
// time page calls (getTimeEntries) on the real axios instance — and mocks
// only the HTTP layer: an axios adapter that records requests and answers
// empty. No network, no DOM.
//
// PO-PICK-FU-F11b: the pick is seeded synchronously (useState initializer),
// so the FIRST request of a page load already carries it. Seeding in an
// effect made the first request go out unfiltered, then a second, filtered
// one right after; the provider source check below pins the synchronous seed.

interface SentRequest {
  url: string;
  params: Record<string, string>;
}

const sent: SentRequest[] = [];

api.defaults.adapter = (config) => {
  sent.push({
    url: config.url ?? "",
    params: (config.params ?? {}) as Record<string, string>,
  });
  return Promise.resolve({
    data: { data: [], total: 0, page: 1, limit: 200 },
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
};

// One page load with a client-filtered page (the time page's fetchEntries):
// the provider's seed feeds activeClientId, the page folds it into the
// outgoing query, the API wrapper sends it.
async function loadPageWithPick(search: string, storageValue: string | null) {
  const activeClientId = initialClientPick(search, storageValue);
  const params = clientRequestParams("", activeClientId);
  await getTimeEntries(Object.fromEntries(params));
}

test("a picked client's organizationId reaches the outgoing request params", async () => {
  sent.length = 0;
  await loadPageWithPick("?client=550e8400-e29b-41d4-a716-446655440000", null);
  equal(sent.length, 1, "the page load sent one request");
  equal(sent[0].url, "/time-entries");
  equal(
    sent[0].params.organizationId,
    "550e8400-e29b-41d4-a716-446655440000",
    "the outgoing request must carry the picked client",
  );
});

test('"all clients" sends no organizationId param', async () => {
  sent.length = 0;
  await loadPageWithPick("", null);
  equal(sent.length, 1);
  equal(
    "organizationId" in sent[0].params,
    false,
    "a cleared pick must send no organizationId at all",
  );
});

test("the FIRST mocked request carries the picked organizationId (F11b)", async () => {
  sent.length = 0;
  // URL and storage disagree: the URL pick wins, and it must be on the very
  // first request — an unfiltered request before the filtered one (the pick
  // seeded in an effect) fails this test.
  await loadPageWithPick("?client=org-url", "org-storage");
  equal(sent.length, 1, "a page load must fire exactly one request");
  equal(sent[0].params.organizationId, "org-url");
});

test("a storage-only pick also reaches the first request", async () => {
  sent.length = 0;
  await loadPageWithPick("", "org-storage");
  equal(sent.length, 1);
  equal(sent[0].params.organizationId, "org-storage");
});

const providerSource = readFileSync(
  fileURLToPath(new URL("../components/client-provider.tsx", import.meta.url)),
  "utf8",
);

test("the provider seeds the pick synchronously, not in an effect (F11b)", () => {
  ok(
    providerSource.includes(
      "useState<string | null>(seedClientPick)",
    ),
    "activeClientId must be seeded in the useState initializer so the first " +
      "request already carries the pick (F11b)",
  );
});
