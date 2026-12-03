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
  const first = await loadClientList("u1", "w1", fetcher);
  const second = await loadClientList("u1", "w1", fetcher);
  equal(fetcher.calls, 1, "the second navigation must not refetch the list");
  equal(first.length, 1);
  equal(second, first, "the cached list is served as-is");
});

test("concurrent loads in one workspace share a single request", async () => {
  invalidateClientList();
  const fetcher = countingFetcher([org("a")]);
  const [one, two] = await Promise.all([
    loadClientList("u1", "w1", fetcher),
    loadClientList("u1", "w1", fetcher),
  ]);
  equal(fetcher.calls, 1, "an in-flight load must be deduped, not doubled");
  equal(one, two);
});

test("a workspace switch -> a new request", async () => {
  invalidateClientList();
  const w1 = countingFetcher([org("a")]);
  const w2 = countingFetcher([org("b")]);
  await loadClientList("u1", "w1", w1);
  await loadClientList("u1", "w1", w1);
  const w2List = await loadClientList("u1", "w2", w2);
  equal(w1.calls, 1, "workspace 1 loaded once");
  equal(w2.calls, 1, "switching workspaces must fetch the new workspace list");
  equal(w2List[0].id, "b");
});

test("an explicit refresh (invalidate) -> a refetch", async () => {
  invalidateClientList();
  const fetcher = countingFetcher([org("a")]);
  await loadClientList("u1", "w1", fetcher);
  await loadClientList("u1", "w1", fetcher);
  invalidateClientList();
  await loadClientList("u1", "w1", fetcher);
  equal(fetcher.calls, 2, "after invalidate the next load refetches");
});

test("a failed load is not cached; the next load retries", async () => {
  invalidateClientList();
  let fail = true;
  const fetcher: ClientListFetcher = () =>
    fail
      ? Promise.reject(new Error("boom"))
      : Promise.resolve([org("a")]);
  await loadClientList("u1", "w1", fetcher).catch(() => undefined);
  fail = false;
  const list = await loadClientList("u1", "w1", fetcher);
  equal(list.length, 1, "a failed load must not poison the cache");
});

// PO-PICK-FU-N2 r2: the entry is keyed by (userId, workspaceId), not by
// workspace alone. A client-role login sees fewer organizations than staff,
// so in a single-page session (sign-out + sign-in WITHOUT a full reload) the
// second user must never be served the first user's client list.
test("same workspace, different user -> a new request", async () => {
  invalidateClientList();
  const staff = countingFetcher([org("a"), org("b")]);
  const client = countingFetcher([org("a")]);
  const staffList = await loadClientList("u-staff", "w1", staff);
  const clientList = await loadClientList("u-client", "w1", client);
  equal(client.calls, 1, "a different user in the same workspace must refetch");
  equal(staffList.length, 2);
  equal(clientList.length, 1, "the second user must not see the first user's list");
  // Same user, same workspace again: still one request per user.
  await loadClientList("u-client", "w1", client);
  equal(client.calls, 1, "the same user still hits the cache");
});

// The sign-out and org-mutation invalidations are wiring checks (store.ts
// pulls in zustand and the "@/..." aliases, organizations-api.ts pulls in
// axios, so neither imports cleanly under `node --test`): they pin that the
// real code paths call invalidateClientList(), and the invalidate -> refetch
// semantics themselves are proven behaviourally by the cache tests above.

const storeSource = readFileSync(
  fileURLToPath(new URL("./store.ts", import.meta.url)),
  "utf8",
);

test("sign-out clears the cached client list -> refetch (r2)", () => {
  ok(
    storeSource.includes("invalidateClientList"),
    "store.ts must import invalidateClientList",
  );
  const logoutBody = storeSource.slice(
    storeSource.indexOf("logout: () => {"),
    storeSource.indexOf("}", storeSource.indexOf("set({ user: null")),
  );
  ok(
    logoutBody.includes("invalidateClientList()"),
    "logout() must call invalidateClientList(): sign-out is a client-side " +
      "router.push (no full reload), so the cache must be dropped here",
  );
  // Sign-in / user switch: setUser must invalidate when the id CHANGES
  // (AuthProvider re-runs setUser with the same user on every navigation).
  const setUserBody = storeSource.slice(
    storeSource.indexOf("setUser: (user) =>"),
    storeSource.indexOf("logout: () => {"),
  );
  ok(
    /state\.user\?\.id\s*!==\s*user\?\.id[\s\S]*invalidateClientList\(\)/.test(
      setUserBody,
    ),
    "setUser() must call invalidateClientList() only when the user id changes",
  );
});

const orgsSource = readFileSync(
  fileURLToPath(new URL("./organizations-api.ts", import.meta.url)),
  "utf8",
);

function mutationBody(src: string, name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  ok(start >= 0, `${name} must exist in organizations-api.ts`);
  const end = src.indexOf("\nexport ", start);
  return src.slice(start, end === -1 ? undefined : end);
}

test("org create/update/delete clear the cached client list -> refetch (r2)", () => {
  ok(
    orgsSource.includes("invalidateClientList"),
    "organizations-api.ts must import invalidateClientList",
  );
  for (const name of ["createOrganization", "updateOrganization", "deleteOrganization"]) {
    const body = mutationBody(orgsSource, name);
    const callAt = body.indexOf("invalidateClientList()");
    ok(callAt >= 0, `${name} must call invalidateClientList()`);
    ok(
      callAt > body.indexOf("await api."),
      `${name} must invalidate only AFTER the mutation succeeded`,
    );
  }
});

const providerSource = readFileSync(
  fileURLToPath(new URL("../components/client-provider.tsx", import.meta.url)),
  "utf8",
);

test("the provider loads the list through the per-workspace cache (N2)", () => {
  ok(
    providerSource.includes("loadClientList(userId, activeWorkspaceId"),
    "ClientProvider must fetch via loadClientList keyed by (user, workspace)",
  );
  ok(
    providerSource.includes("state.user?.id"),
    "ClientProvider must read the signed-in user id from the auth store (r2)",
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
