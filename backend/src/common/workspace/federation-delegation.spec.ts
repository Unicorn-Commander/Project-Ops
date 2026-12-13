import { User, UserRole } from '@prisma/client';
import {
  parseDelegationGrantMode,
  readDelegationHeader,
  resolveFederationDelegation,
  FederationDelegationDeps,
} from './federation-delegation';
import { readTokenScopes } from './federation-token';
import { AuthService } from '../../auth/auth.service';

const WS = '019e50a3-d995-723f-ab66-0f765f92c0f4';
const member = {
  id: 'u1',
  email: 'member@example.test',
  keycloakId: 'kc-member',
  role: UserRole.ADMIN,
  isActive: true,
} as unknown as User;

function principal(overrides: Record<string, unknown> = {}) {
  return Object.assign(
    AuthService.buildFederationPrincipal('customer-ops', ['projects:read']) as any,
    { __workspaceClaim: WS },
    overrides,
  );
}

/** Active workspace-wide grant (DELEG-GRANT-1): admits any eligible member. */
const GRANT_WS_WIDE = [{ delegateUcUid: null, revokedAt: null }];

function deps(overrides: Partial<FederationDelegationDeps> = {}): FederationDelegationDeps {
  return {
    federationActors: 'meeting-ops,customer-ops',
    findActiveUserByKeycloakId: jest.fn(async (k: string) =>
      k === 'kc-member' ? { ...member } : null,
    ),
    isActiveMember: jest.fn(async (_u: User, ws: string) => ws === WS),
    findDelegationGrants: jest.fn(async () => GRANT_WS_WIDE),
    grantMode: 'enforce',
    logWouldRefuse: jest.fn(),
    ...overrides,
  };
}

describe('resolveFederationDelegation', () => {
  it('is a no-op for a human principal or a federation call without X-Uc-Uid', async () => {
    expect(
      await resolveFederationDelegation(deps(), { ...member } as any, 'kc-member', null),
    ).toEqual({
      kind: 'none',
    });
    expect(await resolveFederationDelegation(deps(), principal(), null, WS)).toEqual({
      kind: 'none',
    });
  });

  it('delegates to the named member, read-scoped and bound to the token workspace', async () => {
    const d = await resolveFederationDelegation(deps(), principal(), 'kc-member', WS);
    expect(d.kind).toBe('delegated');
    if (d.kind !== 'delegated') return;
    expect(d.user.id).toBe('u1');
    expect(d.workspaceId).toBe(WS);
    expect(d.scopes).toEqual(['read:projects']);
    expect(d.scopes.some((s) => s.startsWith('write:'))).toBe(false);
    expect(d.user.__workspaceClaim).toBe(WS);
    expect(d.user.__ucUid).toBe('kc-member');
  });

  it.each([
    [
      'actor not allow-listed',
      deps({ federationActors: 'meeting-ops' }),
      principal(),
      'kc-member',
      WS,
    ],
    [
      'actor without a delegation grant',
      deps(),
      principal({ __federationActor: 'meeting-ops' }),
      'kc-member',
      WS,
    ],
    [
      'token lacks projects:read',
      deps(),
      principal({ __federationScopes: ['contacts:read'] }),
      'kc-member',
      WS,
    ],
    ['no workspace claim', deps(), principal({ __workspaceClaim: null }), 'kc-member', null],
    ['request addresses another workspace', deps(), principal(), 'kc-member', 'other-ws'],
    ['unknown user', deps(), principal(), 'kc-nobody', WS],
    [
      'CLIENT user',
      deps({
        findActiveUserByKeycloakId: async () => ({ ...member, role: UserRole.CLIENT }) as User,
      }),
      principal(),
      'kc-member',
      WS,
    ],
    [
      'not a member of the token workspace',
      deps({ isActiveMember: async () => false }),
      principal(),
      'kc-member',
      WS,
    ],
  ])('refuses: %s', async (_label, d, p, uc, ws) => {
    expect((await resolveFederationDelegation(d as any, p, uc as any, ws as any)).kind).toBe(
      'denied',
    );
  });
});

describe('DELEG-GRANT-1 actor grant check', () => {
  it('is denied when no grant exists for (token workspace, actor)', async () => {
    const d = await resolveFederationDelegation(
      deps({ findDelegationGrants: async () => [] }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('denied');
  });

  it('admits any eligible member on a workspace-wide grant', async () => {
    const d = await resolveFederationDelegation(deps(), principal(), 'kc-member', WS);
    expect(d.kind).toBe('delegated');
  });

  it('admits ONLY the named member on a per-member grant', async () => {
    const grants = [{ delegateUcUid: 'kc-member', revokedAt: null }];
    const named = await resolveFederationDelegation(
      deps({ findDelegationGrants: async () => grants }),
      principal(),
      'kc-member',
      WS,
    );
    expect(named.kind).toBe('delegated');
    const other = await resolveFederationDelegation(
      deps({ findDelegationGrants: async () => grants }),
      principal(),
      'kc-other',
      WS,
    );
    expect(other.kind).toBe('denied');
    if (other.kind === 'denied') expect(other.reason).toContain('different delegate');
  });

  it('is denied when the only grant is revoked', async () => {
    const d = await resolveFederationDelegation(
      deps({
        findDelegationGrants: async () => [
          { delegateUcUid: null, revokedAt: new Date('2026-12-01T00:00:00Z') },
        ],
      }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('denied');
  });

  it('keeps denying a CLIENT member even with a workspace-wide grant', async () => {
    const d = await resolveFederationDelegation(
      deps({
        findActiveUserByKeycloakId: async () => ({ ...member, role: UserRole.CLIENT }) as User,
      }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('denied');
  });
});

describe('FEDERATION_DELEGATION_GRANT_MODE', () => {
  it('parses off|shadow|enforce case-insensitively, default shadow, unknown enforce', () => {
    expect(parseDelegationGrantMode('off')).toBe('off');
    expect(parseDelegationGrantMode(' SHADOW ')).toBe('shadow');
    expect(parseDelegationGrantMode('Enforce')).toBe('enforce');
    expect(parseDelegationGrantMode(undefined)).toBe('shadow');
    expect(parseDelegationGrantMode('')).toBe('shadow');
    expect(parseDelegationGrantMode('banana')).toBe('enforce');
  });

  it('shadow: delegates as today and logs federation_delegation_would_refuse', async () => {
    const logWouldRefuse = jest.fn();
    const d = await resolveFederationDelegation(
      deps({ grantMode: 'shadow', findDelegationGrants: async () => [], logWouldRefuse }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('delegated');
    expect(logWouldRefuse).toHaveBeenCalledTimes(1);
    expect(logWouldRefuse).toHaveBeenCalledWith({
      workspaceId: WS,
      actorClientId: 'customer-ops',
      delegateUcUid: 'kc-member',
      reason: expect.any(String),
    });
  });

  it('shadow: a covered grant logs nothing', async () => {
    const logWouldRefuse = jest.fn();
    const d = await resolveFederationDelegation(
      deps({ grantMode: 'shadow', logWouldRefuse }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('delegated');
    expect(logWouldRefuse).not.toHaveBeenCalled();
  });

  it("off: today's behaviour, no grant read and no log", async () => {
    const logWouldRefuse = jest.fn();
    const findDelegationGrants = jest.fn(async () => []);
    const d = await resolveFederationDelegation(
      deps({ grantMode: 'off', findDelegationGrants, logWouldRefuse }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('delegated');
    expect(findDelegationGrants).not.toHaveBeenCalled();
    expect(logWouldRefuse).not.toHaveBeenCalled();
  });

  it('an unknown mode enforces', async () => {
    const d = await resolveFederationDelegation(
      deps({ grantMode: 'shadoww', findDelegationGrants: async () => [] }),
      principal(),
      'kc-member',
      WS,
    );
    expect(d.kind).toBe('denied');
  });
});

describe('helpers', () => {
  it('reads Brigade scopes[] and space-separated scope', () => {
    expect(readTokenScopes({ scopes: ['projects:read', ' '] })).toEqual(['projects:read']);
    expect(readTokenScopes({ scope: 'a b' })).toEqual(['a', 'b']);
    expect(readTokenScopes(null)).toEqual([]);
  });
  it('reads the X-Uc-Uid header case-insensitively as Express lowercases it', () => {
    expect(readDelegationHeader({ 'x-uc-uid': ' kc ' })).toBe('kc');
    expect(readDelegationHeader({ 'x-uc-uid': ['kc', 'x'] })).toBe('kc');
    expect(readDelegationHeader({})).toBeNull();
  });
});
