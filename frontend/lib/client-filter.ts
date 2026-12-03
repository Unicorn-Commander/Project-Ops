// PO-CLIENT-PICK-1 (B4): the client (organization) pick is shared across the
// dashboard via ClientProvider. The contract here is the single source of
// truth for its two encodings: the URL query param name (`client=<id>`, so a
// shareable link carries the filter) and the per-workspace localStorage key
// (so each workspace remembers its own pick and switching resets the pick).

export const CLIENT_PARAM = "client";

export const clientStorageKey = (workspaceId: string): string =>
  `project-ops.client.${workspaceId}`;

/** Read the client pick out of a query string (e.g. window.location.search). */
export function resolveClientParam(
  search: string,
): { organizationId: string } | undefined {
  const value = new URLSearchParams(search).get(CLIENT_PARAM);
  return value ? { organizationId: value } : undefined;
}

/**
 * F11b: the pick computed synchronously, before any effect runs. The URL
 * param wins over the per-workspace storage entry (a shared link carries the
 * filter explicitly); neither present means "all clients" (null).
 * ClientProvider feeds this to its useState initializer so the FIRST
 * client-filtered request of a page load already carries the pick.
 */
export function initialClientPick(
  search: string,
  storageValue: string | null,
): string | null {
  return resolveClientParam(search)?.organizationId ?? storageValue ?? null;
}

/**
 * Rebuild the outgoing query string from a picked client (and the rest of the
 * current query, kept intact). Every client-filtered page feeds the returned
 * value to its API request, so this helper is the single place the pick turns
 * into the `organizationId` request param; the lib test asserts it on the
 * outgoing params.
 */
export function clientRequestParams(
  search: string,
  organizationId: string | null,
): URLSearchParams {
  const params = new URLSearchParams(search);
  if (organizationId) {
    params.set("organizationId", organizationId);
  } else {
    params.delete("organizationId");
  }
  return params;
}
