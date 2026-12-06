import { requestContext } from '../web-app-session';
/**
 * Integration test for the PAT auth flow.
 *
 * Drives the real JwtAuthGuard against in-memory Prisma + PatService
 * to prove the lifecycle that matters most:
 *   mint -> use -> revoke -> 401
 *   mint -> use -> expire -> 401
 *   mint -> use with wrong PAT -> 401
 *
 * Stops short of booting the full Nest HTTP layer (that's covered by
 * the separate integration suite under tests/integration). The point
 * here is to pin the chokepoint logic — the guard's PAT branch — so a
 * future refactor can't quietly weaken it.
 */

import {
  ExecutionContext,
  ForbiddenException,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { PersonalAccessToken, User, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MembershipService } from '../../common/workspace/membership.service';
import { JwtAuthGuard, PAT_NO_WORKSPACE_MESSAGE } from '../guards/jwt-auth.guard';
import { PatScope } from '../guards/pat-scope.decorator';
import { PatService } from './pat.service';

const BOOTSTRAP_WS = '0190a000-7e57-7000-8000-00000000b007';

/** Tenancy-OFF MembershipService stub: echo requested else bootstrap. */
function makeMembership(): MembershipService {
  return {
    resolveAndAuthorize: jest.fn(
      async (_user: User, requested?: string | null) => requested?.trim() || BOOTSTRAP_WS,
    ),
  } as unknown as MembershipService;
}

// Reuse the FakePrisma from the service spec by inlining a minimal
// version here — keeping the two specs independently runnable matters
// more than DRY.
class FakePrisma {
  users = new Map<string, User>();
  tokens = new Map<string, PersonalAccessToken>();
  personalAccessToken = {
    create: async ({ data }: any) => {
      const row: PersonalAccessToken = {
        id: `pat-${this.tokens.size + 1}`,
        workspaceId: data.workspaceId ?? null,
        userId: data.userId,
        name: data.name,
        prefix: data.prefix ?? 'po_pat_',
        tokenHash: data.tokenHash,
        scopes: data.scopes ?? [],
        lastUsedAt: null,
        expiresAt: data.expiresAt ?? null,
        createdAt: new Date(),
        revokedAt: null,
        tokenVersion: data.tokenVersion ?? 0,
      };
      this.tokens.set(row.id, row);
      return row;
    },
    findMany: async ({ where, include }: any) => {
      let rows = Array.from(this.tokens.values());
      if (where?.revokedAt === null) rows = rows.filter((r) => r.revokedAt === null);
      if (where?.AND) {
        const now = new Date();
        rows = rows.filter((r) => r.expiresAt === null || r.expiresAt > now);
      }
      if (include?.user) return rows.map((r) => ({ ...r, user: this.users.get(r.userId) }));
      return rows;
    },
    findUnique: async ({ where }: any) => this.tokens.get(where.id) ?? null,
    update: async ({ where, data }: any) => {
      const existing = this.tokens.get(where.id);
      if (!existing) throw new Error('not found');
      const updated = { ...existing, ...data };
      this.tokens.set(where.id, updated);
      return updated;
    },
  };
}

function makeUser(): User {
  return {
    id: 'user-1',
    email: 'aaron@example.com',
    username: 'aaron',
    firstName: 'Aaron',
    lastName: 'Stransky',
    role: UserRole.ADMIN,
    keycloakId: null,
    isActive: true,
    lastLoginAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    password: null,
    forcePasswordChange: false,
  } as User;
}

// A decorated controller fixture: the guard reads the route resource via
// Reflector (PO-CDX30-A1), so the PAT-flow contexts need a real @PatScope
// class for the PAT branch to resolve a resource.
class ProjectsController {}
PatScope('projects')(ProjectsController);

function makeContext(
  authHeader?: string,
  extra?: { headers?: Record<string, any>; params?: Record<string, any> },
): ExecutionContext {
  const req: any = {
    method: 'GET',
    headers: {
      ...(authHeader ? { authorization: authHeader } : {}),
      ...(extra?.headers ?? {}),
    },
    params: extra?.params ?? {},
  };
  return {
    // JwtAuthGuard now short-circuits non-HTTP contexts (it's a global guard);
    // a real ExecutionContext always exposes getType(), so the mock must too.
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }) as any,
    getHandler: () => ({}) as any,
    getClass: () => ProjectsController,
  } as ExecutionContext;
}

function makeReflector(isPublic = false): Reflector {
  if (!isPublic) {
    // Every key (isPublic, the PO-CDX30-A1 PAT_RESOURCE_KEY, ...) resolves to
    // the real metadata on the controller fixture, as the production
    // Reflector does; isPublic metadata is absent so the route stays
    // protected.
    return new Reflector();
  }
  // The @Public() metadata is set inline on a local class so the production
  // Reflector reads it, and the route is treated as public before auth.
  const Public = (target: object) => {
    (SetMetadata('isPublic', true) as (t: object) => object)(target);
    return target;
  };
  class PublicController {}
  Public(PublicController);
  const reflector = new Reflector();
  return {
    getAllAndOverride: (key: string, targets: unknown[]) => {
      if (key === 'isPublic') return true;
      return reflector.getAllAndOverride(key, [PublicController, ...(targets ?? [])] as any);
    },
  } as unknown as Reflector;
}

function makeGuard(patService: PatService, config?: ConfigService): JwtAuthGuard {
  const moduleRef = {
    get: () => patService,
  } as unknown as ModuleRef;
  const guard = new JwtAuthGuard(makeReflector(false), moduleRef, config);
  // Stub the underlying Passport JWT canActivate so a missing JWT
  // doesn't crash the test (we only care about the PAT branch here).
  (guard as any).__proto__.__proto__.canActivate = jest.fn(() => false);
  return guard;
}

describe('PAT auth flow', () => {
  let prisma: FakePrisma;
  let service: PatService;
  let user: User;

  beforeEach(() => {
    prisma = new FakePrisma();
    user = makeUser();
    prisma.users.set(user.id, user);
    service = new PatService(prisma as unknown as PrismaService, makeMembership());
  });

  it('mint -> use -> success (user attached to request)', async () => {
    const created = await service.create(user, {
      name: 'Claude Code',
      scopes: ['read:projects'],
    });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`);
    const allowed = await guard.canActivate(ctx);
    expect(allowed).toBe(true);
    const req: any = ctx.switchToHttp().getRequest();
    expect(req.user.id).toBe(user.id);
    expect(req.pat.scopes).toEqual(['read:projects']);
    // The PAT's workspace becomes the request's effective claim + resolved id
    // so the GUC chokepoint scopes every query to it.
    expect(req.user.__workspaceClaim).toBe(BOOTSTRAP_WS);
    expect(req.workspaceId).toBe(BOOTSTRAP_WS);
  });

  it('accepts a PAT when the OIDC issuer allowlist is configured', async () => {
    const created = await service.create(user, { name: 'API access' });
    const config = {
      get: (key: string) =>
        key === 'OIDC_TRUSTED_ISSUERS'
          ? 'https://auth.example.com/realms/uchub,https://dev.example.com/realms/uchub'
          : undefined,
    } as ConfigService;
    const guard = makeGuard(service, config);
    const ctx = makeContext(`Bearer ${created.plaintext}`);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect((ctx.switchToHttp().getRequest() as any).user.id).toBe(user.id);
    expect((ctx.switchToHttp().getRequest() as any).pat.id).toBe(created.id);
  });

  // ── Acceptance 9.6: a PAT for W1 cannot act on W2 ────────────────────────
  it('PAT bound to W1 + matching X-Workspace-Id header -> allowed', async () => {
    const created = await service.create(user, { name: 'W1', workspaceId: BOOTSTRAP_WS });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`, {
      headers: { 'x-workspace-id': BOOTSTRAP_WS },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect((ctx.switchToHttp().getRequest() as any).workspaceId).toBe(BOOTSTRAP_WS);
  });

  it('PAT bound to W1 + X-Workspace-Id header for W2 -> 403', async () => {
    const created = await service.create(user, { name: 'W1', workspaceId: BOOTSTRAP_WS });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`, {
      headers: { 'x-workspace-id': 'ws-2-other' },
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('PAT bound to W1 + path param workspaceId=W2 -> 403 (path precedence)', async () => {
    const created = await service.create(user, { name: 'W1', workspaceId: BOOTSTRAP_WS });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`, {
      params: { workspaceId: 'ws-2-other' },
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('PAT with no explicit workspace target -> binds to its own workspace', async () => {
    const created = await service.create(user, { name: 'W1', workspaceId: BOOTSTRAP_WS });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect((ctx.switchToHttp().getRequest() as any).user.__workspaceClaim).toBe(BOOTSTRAP_WS);
  });

  it('PAT with no workspace binding is refused with 401 (PO-TOK-2)', async () => {
    const created = await service.create(user, { name: 'legacy' });
    // Simulate a legacy row minted before workspace scoping.
    prisma.tokens.set(created.id, { ...prisma.tokens.get(created.id)!, workspaceId: null });
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`, {
      headers: { 'x-workspace-id': BOOTSTRAP_WS },
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(ctx)).rejects.toThrow(PAT_NO_WORKSPACE_MESSAGE);
    expect((ctx.switchToHttp().getRequest() as any).user).toBeUndefined();
  });

  it('mint -> revoke -> use -> 401', async () => {
    const created = await service.create(user, { name: 'X' });
    await service.revoke(user.id, created.id);
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`);
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('mint -> expire -> use -> 401', async () => {
    const created = await service.create(user, {
      name: 'X',
      expiresAt: new Date(Date.now() + 60_000),
    });
    // Force-expire the row directly.
    prisma.tokens.get(created.id)!.expiresAt = new Date(Date.now() - 1_000);
    const guard = makeGuard(service);
    const ctx = makeContext(`Bearer ${created.plaintext}`);
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('wrong PAT plaintext -> 401', async () => {
    await service.create(user, { name: 'X' });
    const guard = makeGuard(service);
    const ctx = makeContext('Bearer po_pat_obviously-wrong-value');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('non-PAT bearer falls through to the JWT guard', async () => {
    const guard = makeGuard(service);
    const ctx = makeContext('Bearer eyJhbGciOi.payload.sig');
    // Our stubbed super.canActivate returns false -> guard returns false.
    const allowed = await guard.canActivate(ctx);
    expect(allowed).toBe(false);
  });

  it('public routes bypass auth entirely', async () => {
    const moduleRef = { get: () => service } as unknown as ModuleRef;
    const guard = new JwtAuthGuard(makeReflector(true), moduleRef);
    const ctx = makeContext();
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});

// Service fixtures here run as an authenticated web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
