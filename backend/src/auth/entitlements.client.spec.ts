import { UserRole, WorkspaceRole } from '@prisma/client';
import {
  resolveEntitlement,
  mapEntitlementRole,
  mapEntitlementWorkspaceRole,
  ucEntitlementsUrl,
  projectOpsFeatureKey,
  entitlementsEnabled,
  entitlementsFailOpen,
  __resetFailOpenWarningForTests,
  entitlementsAllowlistFallback,
  DEFAULT_PROJECT_OPS_FEATURE_KEY,
} from './entitlements.client';

const env =
  (vars: Record<string, string | undefined>) =>
  (k: string): string | undefined =>
    vars[k];

const silent = { log: () => {}, warn: () => {}, error: () => {} };

/** Minimal fetch Response stand-in. */
const resp = (status: number, body?: unknown, opts?: { badJson?: boolean }) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (opts?.badJson) throw new Error('unexpected token < in JSON');
      return body;
    },
  }) as unknown as Response;

const ARMED_URL = 'https://api.unicorncommander.ai/api/v1/entitlements';

describe('mapEntitlementRole', () => {
  // A customer org owner must NOT be a global ADMIN: User.role has no
  // workspace dimension, so that made every paying customer an admin of the
  // shared users table and of every ADMIN-only route. Owner power is the
  // workspace membership (mapEntitlementWorkspaceRole -> OWNER).
  it('maps a customer org owner -> STAFF globally (case-insensitive)', () => {
    expect(mapEntitlementRole('owner')).toBe(UserRole.STAFF);
    expect(mapEntitlementRole('Owner')).toBe(UserRole.STAFF);
    expect(mapEntitlementRole('  OWNER ', false)).toBe(UserRole.STAFF);
  });

  it('keeps global ADMIN only for the OPERATOR org owner', () => {
    expect(mapEntitlementRole('owner', true)).toBe(UserRole.ADMIN);
    expect(mapEntitlementRole('  Owner ', true)).toBe(UserRole.ADMIN);
    expect(mapEntitlementRole('admin', true)).toBe(UserRole.STAFF);
    expect(mapEntitlementRole('member', true)).toBe(UserRole.STAFF);
  });

  it('maps every other org role -> STAFF (never MANAGER/CLIENT)', () => {
    for (const r of ['admin', 'billing_admin', 'member', 'something-else', '', undefined, null]) {
      expect(mapEntitlementRole(r as any)).toBe(UserRole.STAFF);
    }
  });
});

describe('mapEntitlementWorkspaceRole', () => {
  it('maps owner -> OWNER of the org workspace (case-insensitive)', () => {
    expect(mapEntitlementWorkspaceRole('owner')).toBe(WorkspaceRole.OWNER);
    expect(mapEntitlementWorkspaceRole('  Owner ')).toBe(WorkspaceRole.OWNER);
  });

  it('maps every other org role -> MEMBER', () => {
    for (const r of ['admin', 'billing_admin', 'member', 'something-else', '', undefined, null]) {
      expect(mapEntitlementWorkspaceRole(r as any)).toBe(WorkspaceRole.MEMBER);
    }
  });
});

describe('config helpers', () => {
  it('ucEntitlementsUrl trims whitespace + trailing slashes, null when unset', () => {
    expect(ucEntitlementsUrl(env({}))).toBeNull();
    expect(ucEntitlementsUrl(env({ UC_ENTITLEMENTS_URL: '   ' }))).toBeNull();
    expect(ucEntitlementsUrl(env({ UC_ENTITLEMENTS_URL: `  ${ARMED_URL}/// ` }))).toBe(ARMED_URL);
  });

  it('projectOpsFeatureKey defaults to project_ops_access', () => {
    expect(projectOpsFeatureKey(env({}))).toBe(DEFAULT_PROJECT_OPS_FEATURE_KEY);
    expect(projectOpsFeatureKey(env({ PROJECT_OPS_FEATURE_KEY: 'po_premium' }))).toBe('po_premium');
  });

  it('entitlementsEnabled requires BOTH the flag and a URL', () => {
    expect(entitlementsEnabled(env({}))).toBe(false);
    expect(entitlementsEnabled(env({ PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true' }))).toBe(false); // no URL
    expect(entitlementsEnabled(env({ UC_ENTITLEMENTS_URL: ARMED_URL }))).toBe(false); // flag off
    expect(
      entitlementsEnabled(
        env({ PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true', UC_ENTITLEMENTS_URL: ARMED_URL }),
      ),
    ).toBe(true);
    expect(
      entitlementsEnabled(
        env({ PROJECT_OPS_ENTITLEMENTS_ENABLED: '1', UC_ENTITLEMENTS_URL: ARMED_URL }),
      ),
    ).toBe(true);
    expect(
      entitlementsEnabled(
        env({ PROJECT_OPS_ENTITLEMENTS_ENABLED: 'no', UC_ENTITLEMENTS_URL: ARMED_URL }),
      ),
    ).toBe(false);
  });

  it('entitlementsFailOpen defaults to false (fail closed)', () => {
    expect(entitlementsFailOpen(env({}))).toBe(false);
    expect(entitlementsFailOpen(env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'true' }))).toBe(true);
  });

  // PO-CONFIG-2: an unrecognized FAIL_OPEN value must still resolve false
  // (fail closed) but warn ONCE per process naming the variable, echoing at
  // most the first 16 characters of the value.
  describe('entitlementsFailOpen unrecognized values (PO-CONFIG-2)', () => {
    const warns: string[] = [];
    const capture = { log: () => {}, warn: (m: string) => warns.push(m), error: () => {} };

    beforeEach(() => {
      warns.length = 0;
      __resetFailOpenWarningForTests();
    });

    it('treats "ture" as false AND warns once naming the variable', () => {
      expect(
        entitlementsFailOpen(env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'ture' }), capture),
      ).toBe(false);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain('PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN');
      expect(warns[0]).toMatch(/treated as false/);
    });

    it('accepts true words with no warning', () => {
      for (const v of ['true', '1', 'yes', 'on', 'TRUE', ' 1 ']) {
        expect(entitlementsFailOpen(env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: v }), capture)).toBe(
          true,
        );
      }
      expect(warns).toHaveLength(0);
    });

    it('accepts false words and unset with no warning', () => {
      for (const v of ['false', '0', 'no', 'off', 'OFF', ' 0 ', '', '   ', undefined]) {
        expect(entitlementsFailOpen(env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: v }), capture)).toBe(
          false,
        );
      }
      expect(entitlementsFailOpen(env({}), capture)).toBe(false);
      expect(warns).toHaveLength(0);
    });

    it('warns once per process across repeated reads of "ture"', () => {
      const getEnv = env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'ture' });
      expect(entitlementsFailOpen(getEnv, capture)).toBe(false);
      expect(entitlementsFailOpen(getEnv, capture)).toBe(false);
      expect(warns).toHaveLength(1);
    });

    it('echoes at most the first 16 characters of the value', () => {
      const junk = 'yes please and thank you kindly';
      expect(entitlementsFailOpen(env({ PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: junk }), capture)).toBe(
        false,
      );
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain('yes please and t');
      expect(warns[0]).not.toContain('thank you');
    });
  });

  it('entitlementsAllowlistFallback defaults to false (pure enforce)', () => {
    expect(entitlementsAllowlistFallback(env({}))).toBe(false);
    expect(
      entitlementsAllowlistFallback(env({ PROJECT_OPS_ENTITLEMENTS_ALLOWLIST_FALLBACK: 'true' })),
    ).toBe(true);
    expect(
      entitlementsAllowlistFallback(env({ PROJECT_OPS_ENTITLEMENTS_ALLOWLIST_FALLBACK: 'on' })),
    ).toBe(true);
  });
});

describe('resolveEntitlement', () => {
  const armed = env({ UC_ENTITLEMENTS_URL: ARMED_URL });

  it('is indeterminate when the URL is unset (never throws)', async () => {
    const r = await resolveEntitlement('tok', { getEnv: env({}), logger: silent });
    expect(r.outcome).toBe('indeterminate');
    expect(r.reason).toMatch(/UC_ENTITLEMENTS_URL unset/);
  });

  it('is indeterminate when there is no bearer token to forward', async () => {
    const r = await resolveEntitlement('', { getEnv: armed, logger: silent });
    expect(r.outcome).toBe('indeterminate');
    expect(r.reason).toMatch(/no bearer token/);
  });

  it('ALLOWS a 200 whose entitlements include the feature key, mapping the role + parsing org/tier', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        org_id: 'org-123',
        org_name: 'Fictional Acme Studio',
        tier: 'managed',
        role: 'owner',
        entitlements: ['project_ops_access', 'contact_ops_access'],
      }),
    );
    const r = await resolveEntitlement('uchub-bearer', {
      getEnv: armed,
      logger: silent,
      fetchImpl,
    });

    expect(r.outcome).toBe('allowed');
    expect(r.role).toBe(UserRole.STAFF);
    expect(r.workspaceRole).toBe(WorkspaceRole.OWNER);
    expect(r.orgId).toBe('org-123');
    expect(r.tier).toBe('managed');
    expect(r.displayNameHint).toBe('Fictional Acme Studio');

    // Forwards the uchub Bearer on a GET to the configured URL.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0];
    expect(calledUrl).toBe(ARMED_URL);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer uchub-bearer');
  });

  // AUD-PO-5 fix: a slug is not a display name. With no org name the hint is
  // null, so the workspace gets the placeholder and the owner is prompted.
  it('never uses an org slug as the display-name hint', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        org_id: 'o',
        org_slug: 'fictional-acme-1a2b3c4d',
        slug: 'fictional-acme',
        data: { org_slug: 'fictional-acme-data', slug: 'fictional-acme-data' },
        role: 'owner',
        entitlements: ['project_ops_access'],
      }),
    );
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('allowed');
    expect(r.displayNameHint).toBeNull();
  });

  it('maps a non-owner entitled org role to STAFF', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        org_id: 'o',
        tier: 'team',
        role: 'member',
        entitlements: ['project_ops_access'],
      }),
    );
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('allowed');
    expect(r.role).toBe(UserRole.STAFF);
    expect(r.workspaceRole).toBe(WorkspaceRole.MEMBER);
  });

  it('keeps global ADMIN for the owner of the operator org only', async () => {
    const OPERATOR_ORG = '01924a3c-0000-7000-8000-00000000a0a0';
    const owner = (org_id: string) => {
      const body = { org_id, tier: 'managed', role: 'owner', entitlements: ['project_ops_access'] };
      return jest.fn().mockResolvedValue(resp(200, body));
    };
    const getEnv = env({
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true',
      UC_ENTITLEMENTS_URL: ARMED_URL,
      DEFAULT_WORKSPACE_ID: OPERATOR_ORG,
    });

    const operator = await resolveEntitlement('t', {
      getEnv,
      logger: silent,
      fetchImpl: owner(OPERATOR_ORG),
    });
    expect(operator.role).toBe(UserRole.ADMIN);
    expect(operator.workspaceRole).toBe(WorkspaceRole.OWNER);

    const customer = await resolveEntitlement('t', {
      getEnv,
      logger: silent,
      fetchImpl: owner('01924a3c-0000-7000-8000-0000000000c5'),
    });
    expect(customer.role).toBe(UserRole.STAFF);
    expect(customer.workspaceRole).toBe(WorkspaceRole.OWNER);
  });

  it('ALLOWS when the list is named feature_keys instead of entitlements', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        org_id: 'o',
        tier: 'managed',
        role: 'owner',
        feature_keys: ['project_ops_access'],
      }),
    );
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('allowed');
    expect(r.role).toBe(UserRole.STAFF);
    expect(r.workspaceRole).toBe(WorkspaceRole.OWNER);
  });

  it('ALLOWS when the payload is nested under data', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        data: { org_id: 'o', tier: 'team', role: 'member', entitlements: ['project_ops_access'] },
      }),
    );
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('allowed');
    expect(r.role).toBe(UserRole.STAFF);
    expect(r.orgId).toBe('o');
  });

  it('honors a custom PROJECT_OPS_FEATURE_KEY', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(resp(200, { entitlements: ['po_premium'], role: 'owner' }));
    const getEnv = env({ UC_ENTITLEMENTS_URL: ARMED_URL, PROJECT_OPS_FEATURE_KEY: 'po_premium' });
    const r = await resolveEntitlement('t', { getEnv, logger: silent, fetchImpl });
    expect(r.outcome).toBe('allowed');
  });

  it('DENIES a 200 whose entitlements omit the feature key', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      resp(200, {
        org_id: 'o',
        tier: 'free',
        role: 'owner',
        entitlements: ['contact_ops_access'],
      }),
    );
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('denied');
    expect(r.role).toBeNull();
    expect(r.reason).toMatch(/lacks 'project_ops_access'/);
  });

  it('DENIES a 401/403 token rejection (definitive, not an outage)', async () => {
    for (const status of [401, 403]) {
      const fetchImpl = jest.fn().mockResolvedValue(resp(status));
      const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
      expect(r.outcome).toBe('denied');
      expect(r.reason).toMatch(new RegExp(`status ${status}`));
    }
  });

  it('is INDETERMINATE on a 5xx (an outage, not a verdict)', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(resp(503));
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('indeterminate');
  });

  it('is INDETERMINATE when the network throws', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('indeterminate');
    expect(r.reason).toMatch(/unreachable/);
  });

  it('is INDETERMINATE when the body is not JSON', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(resp(200, undefined, { badJson: true }));
    const r = await resolveEntitlement('t', { getEnv: armed, logger: silent, fetchImpl });
    expect(r.outcome).toBe('indeterminate');
    expect(r.reason).toMatch(/not JSON/);
  });
});
