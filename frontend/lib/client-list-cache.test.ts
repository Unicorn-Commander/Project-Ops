import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  invalidateClientList,
  loadClientList,
  type ClientListFetcher,
} from "./client-list-cache.ts";
import type { Organization } from "./organizations-api.ts";

// PO-PICK-FU-N2: the client list loads ONCE per workspace. The provider used
// to refetch the full list on every page navigation (its effect depended on
// the pathname); these tests drive the real cache the provider now uses with
// a counting fetcher: two navigations in the same workspace must produce ONE
// fetch, a workspace switch a NEW fetch, an explicit refresh (invalidate) a
// refetch. No network, no DOM.
//
// The provider source check pins the wiring: ClientProvider must go through
// loadClientList, never call getAllOrganizations directly.

// Minimal stand-in for a fetched client row; the cache never inspects rows.
type ClientRow = Pick<
  Organization,
  "id" | "name" | "type" | "isActive" | "portalAccessEnabled" | "createdAt" | "updatedAt"
>;

function org(id: string): ClientRow {
  const now = "1970-01-01T00:00:00.000Z";
  return {
    id,
    name: `Client ${id}`,
    type: "BUSINESS",
    isActive: true,
    portalAccessEnabled: false,
    createdAt: now,
    updatedAt: now,
  };
}

function countingFetcher(list: ClientRow[]) {
  const fetcher = (() => {
    fetcher.calls += 1;
    return Promise.resolve(list);
  }) as ClientListFetcher & { calls: number };
  fetcher.calls = 0;
  return fetcher;
}

test("two navigations in the same workspace -> one list request", async () => {
  invalidateClientList();
  const fetcher = countingFetcher([org("a")]);
  // Navigation 1 (mount) and navigation 2 (client-side nav) in workspace w1.
  const first = await loadClientList("w1", fetcher);
  const second = await loadClientList("w1", fetcher);
  equal(fetcher.calls, 1, "the second navigation must not refetch the list");
  equal(first.length, 1);
  equal(second, first, "the cached list is served as-is");
});

test("concurrent loads in one workspace share a single request", async () => {
  invalidateClientList();
  const fetcher = countingFetcher([org("a")]);
  const [one, two] = await Promise.all([
    loadClientList("w1", fetcher),
    loadClientList("w1", fetcher),
  ]);
  equal(fetcher.calls, 1, "an in-flight load must be deduped, not doubled");
  equal(one, two);
});

test("a workspace switch -> a new request", async () => {
  invalidateClientList();
  const w1 = countingFetcher([org("a")]);
  const w2 = countingFetcher([org("b")]);
  await loadClientList("w1", w1);
  await loadClientList("w1", w1);
  const w2List = await loadClientList("w2", w2);
  equal(w1.calls, 1, "workspace 1 loaded once");
  equal(w2.calls, 1, "switching workspaces must fetch the new workspace list");
  equal(w2List[0].id, "b");
});

test("an explicit refresh (invalidate) -> a refetch", async () => {
  invalidateClientList();
  const fetcher = countingFetcher([org("a")]);
  await loadClientList("w1", fetcher);
  await loadClientList("w1", fetcher);
  invalidateClientList();
  await loadClientList("w1", fetcher);
  equal(fetcher.calls, 2, "after invalidate the next load refetches");
});

test("a failed load is not cached; the next load retries", async () => {
  invalidateClientList();
  let fail = true;
  const fetcher: ClientListFetcher = () =>
    fail
      ? Promise.reject(new Error("boom"))
      : Promise.resolve([org("a")]);
  await loadClientList("w1", fetcher).catch(() => undefined);
  fail = false;
  const list = await loadClientList("w1", fetcher);
  equal(list.length, 1, "a failed load must not poison the cache");
});

const providerSource = readFileSync(
  fileURLToPath(new URL("../components/client-provider.tsx", import.meta.url)),
  "utf8",
);

test("the provider loads the list through the per-workspace cache (N2)", () => {
  ok(
    providerSource.includes("loadClientList(activeWorkspaceId"),
    "ClientProvider must fetch via loadClientList keyed by workspace id",
  );
  ok(
    !/getAllOrganizations\(\)/.test(providerSource),
    "ClientProvider must not call getAllOrganizations() directly (that is " +
      "the per-navigation refetch N2 removes)",
  );
  ok(
    providerSource.includes("invalidateClientList()"),
    "the provider must expose an explicit refresh that drops the cache",
  );
});
