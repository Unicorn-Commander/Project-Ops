// PO-PICK-FU-N2: the client (organization) list loads ONCE per workspace.
// ClientProvider used to refetch the full list on every page navigation
// because its effect depended on the pathname. This module keeps a single
// cache entry keyed by workspace id and dedupes concurrent in-flight loads,
// so navigating inside a workspace reuses the cached list; a workspace
// switch or an explicit invalidateClientList() (the provider's refresh)
// refetches. The provider still re-validates the pick against the list it
// gets back, cached or fresh — this only removes the repeated HTTP request.

import type { Organization } from "./organizations-api";

export type ClientListFetcher = () => Promise<Organization[]>;

interface CacheEntry {
  workspaceId: string;
  clients: Organization[];
  inflight: Promise<Organization[]> | null;
}

let entry: CacheEntry | null = null;

/**
 * Resolve the client list for `workspaceId`: the cached list on a hit, the
 * in-flight request while one is running, or a fresh fetch otherwise. The
 * fetcher is injected so this stays free of the API layer (and testable).
 */
export function loadClientList(
  workspaceId: string,
  fetcher: ClientListFetcher,
): Promise<Organization[]> {
  if (entry && entry.workspaceId === workspaceId) {
    if (entry.inflight) return entry.inflight;
    return Promise.resolve(entry.clients);
  }
  const inflight = fetcher().then(
    (clients) => {
      entry = { workspaceId, clients, inflight: null };
      return clients;
    },
    (err: unknown) => {
      // A failed load must not poison the cache: drop the entry so the next
      // navigation retries, then rethrow for the caller.
      if (entry && entry.inflight === inflight) entry = null;
      throw err;
    },
  );
  entry = { workspaceId, clients: [], inflight };
  return inflight;
}

/** Drop the cached list (explicit refresh); the next load refetches. */
export function invalidateClientList(): void {
  entry = null;
}
