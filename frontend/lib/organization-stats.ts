// PO-FREE-WALK-1 F-1 (send-back SB-2 / R3-1): the Organizations page renders
// stats.byType.agency / .business / .individual with no guard, so a shape
// missing ANY of the three (the backend counts active orgs only — a workspace
// whose sole org is inactive, or a brand-new Free org, returns none of the
// three) throws inside React and takes the whole page down with it. Coerce the
// response once, at the API boundary, so the page stays crash-free on
// whatever the server sent.
//
// This module is pure (no imports of ./api) so it loads under
// `node --experimental-strip-types --test`; organizations-api.ts re-exports it
// and routes its stats call through it.

export interface OrganizationStats {
  total: number;
  active: number;
  byType: {
    agency: number;
    business: number;
    individual: number;
    partner: number;
  };
  withPortalAccess: number;
  totalContacts: number;
}

export function normalizeOrganizationStats(
  raw: Partial<OrganizationStats> | null | undefined,
): OrganizationStats {
  return {
    total: raw?.total ?? 0,
    active: raw?.active ?? 0,
    byType: {
      agency: raw?.byType?.agency ?? 0,
      business: raw?.byType?.business ?? 0,
      individual: raw?.byType?.individual ?? 0,
      partner: raw?.byType?.partner ?? 0,
    },
    withPortalAccess: raw?.withPortalAccess ?? 0,
    totalContacts: raw?.totalContacts ?? 0,
  };
}
