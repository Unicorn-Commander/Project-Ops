// PO-PICK-FU-N2: the client (organization) list loads ONCE per workspace.
// ClientProvider used to refetch the full list on every page navigation
// because its effect depended on the pathname. This module keeps a single
// cache entry keyed by (userId, workspaceId) and dedupes concurrent
// in-flight loads, so navigating inside a workspace reuses the cached list;
// a workspace switch, a different signed-in user, or an explicit
// invalidateClientList() (the provider's refresh, the auth store's
// sign-out/user switch, and the organization mutations in
// organizations-api) refetches. The user id is part of the key because a
// client-role login sees fewer organizations than staff: in a single-page
// session the second user must never be served the first user's list. The
// provider still re-validates the pick against the list it gets back,
// cached or fresh — this only removes the repeated HTTP request.

import type { Organization } from "./organizations-api";

export type ClientListFetcher = () => Promise<Organization[]>;

interface CacheEntry {
  userId: string | null;
  workspaceId: string;
  clients: Organization[];
  inflight: Promise<Organization[]> | null;
}

let entry: CacheEntry | null = null;

/**
 * Resolve the client list for the signed-in `userId` in `workspaceId`: the
 * cached list on a hit, the in-flight request while one is running, or a
 * fresh fetch otherwise. The fetcher is injected so this stays free of the
 * API layer (and testable).
 */
export function loadClientList(
  userId: string | null,
  workspaceId: string,
  fetcher: ClientListFetcher,
): Promise<Organization[]> {
  if (entry && entry.userId === userId && entry.workspaceId === workspaceId) {
    if (entry.inflight) return entry.inflight;
    return Promise.resolve(entry.clients);
  }
  const inflight = fetcher().then(
    (clients) => {
      entry = { userId, workspaceId, clients, inflight: null };
      return clients;
    },
    (err: unknown) => {
      // A failed load must not poison the cache: drop the entry so the next
      // navigation retries, then rethrow for the caller.
      if (entry && entry.inflight === inflight) entry = null;
      throw err;
    },
  );
  entry = { userId, workspaceId, clients: [], inflight };
  return inflight;
}

/**
 * Drop the cached list; the next load refetches. Callers: the provider's
 * explicit refresh, the auth store (sign-out / signed-in user change) and
 * the organization create/update/delete mutations.
 */
export function invalidateClientList(): void {
  entry = null;
}
