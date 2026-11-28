import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { AuthService } from './auth.service';

describe('OIDC issuer user isolation', () => {
  const primary = 'https://a.example.com/realms/uchub';
  const secondary = 'https://b.example.com/realms/uchub';
  const users = new Map<string, any>();
  let auth: AuthService;

  beforeEach(() => {
    users.clear();
    const config = {
      get: (key: string) =>
        ({
          KEYCLOAK_URL: 'https://a.example.com',
          KEYCLOAK_REALM: 'uchub',
          OIDC_TRUSTED_ISSUERS: `${primary},${secondary}`,
        })[key],
    } as ConfigService;
    const usersService = {
      findByKeycloakId: async (id: string) => users.get(id) ?? null,
      create: async (input: any) => {
        const user = { ...input, id: `user-${users.size + 1}`, isActive: true };
        users.set(input.keycloakId, user);
        return user;
      },
    };
    const prisma = {
      user: {
        findMany: async ({ where }: any) =>
          [...users.values()].filter((user) => user.email.toLowerCase() === where.email.equals),
      },
    };
    auth = new AuthService(
      usersService as any,
      {} as any,
      config,
      prisma as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
      allowed: true,
      role: UserRole.STAFF,
      reason: 'fictional test access',
      orgId: null,
      displayNameHint: null,
    });
  });

  it('keeps the primary legacy sub while separating an identical sub from another issuer', async () => {
    const a = await auth.validateKeycloakUser(
      'same-sub',
      { email: 'a@example.com', preferred_username: 'shared-name' },
      undefined,
      primary,
    );
    const b = await auth.validateKeycloakUser(
      'same-sub',
      { email: 'b@example.com', preferred_username: 'shared-name' },
      undefined,
      secondary,
    );
    expect(a.id).not.toBe(b.id);
    expect(a.keycloakId).toBe('same-sub');
    expect(b.keycloakId).toMatch(/^oidc:/);
    expect(b.username).toBe('b@example.com');
    // Steady state: a token from the SAME issuer and sub must hit the SAME
    // row, not mint a doubled key.
    expect(
      await auth.validateKeycloakUser('same-sub', { email: 'b@example.com' }, undefined, secondary),
    ).toBe(b);
  });

  it('does not link a second issuer to an existing issuer account by email', async () => {
    await auth.validateKeycloakUser(
      'same-sub',
      { email: 'person@example.com' },
      undefined,
      primary,
    );
    // A fresh secondary-issuer token for an ALREADY-LINKED email is refused:
    // the email belongs to a different (primary) identity key.
    await expect(
      auth.validateKeycloakUser(
        'same-sub',
        { email: 'person@example.com', email_verified: true },
        undefined,
        secondary,
      ),
    ).rejects.toThrow(UnauthorizedException);
    // A fresh secondary-issuer token for an UNLINKED email JIT-provisions a
    // new row under the namespaced key — the connected state that must never
    // be linked to the primary row.
    const fresh = await auth.validateKeycloakUser(
      'other-sub',
      { email: 'fresh@example.com', email_verified: true },
      undefined,
      secondary,
    );
    expect(fresh.keycloakId).toMatch(/^oidc:/);
    // Steady state: the same token again hits the same namespaced row.
    expect(
      await auth.validateKeycloakUser(
        'other-sub',
        { email: 'fresh@example.com' },
        undefined,
        secondary,
      ),
    ).toBe(fresh);
  });
});
