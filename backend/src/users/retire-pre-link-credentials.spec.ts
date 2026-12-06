import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import {
  RetirePrisma,
  applyRetirement,
  countLinked,
  runRetirement,
} from './retire-pre-link-credentials';
import { AuthService } from '../auth/auth.service';
import { PatService } from '../auth/pat/pat.service';
import { PAT_PREFIX } from '../auth/pat/pat.constants';
import { UsersService } from './users.service';

/**
 * The release step (scripts/retire-pre-link-credentials.ts) for rows that
 * were SSO-linked BEFORE the link started bumping the session generation.
 * It bumps `tokenVersion` on every linked row and nothing else: passwords
 * and personal access tokens are left alone. Dry run by default; counts
 * only on stdout.
 */

type URow = {
  id: string;
  email: string;
  username: string;
  role: UserRole;
  keycloakId: string | null;
  password: string | null;
  forcePasswordChange: boolean | null;
  localLoginAllowed: boolean;
  tokenVersion: number;
  isActive: boolean;
  firstName: string;
  lastName: string;
};
type PRow = {
  id: string;
  userId: string;
  tokenHash: string;
  revokedAt: Date | null;
  expiresAt: Date | null;
  workspaceId: string | null;
  tokenVersion: number;
};

const isLinked = (u: URow, w: any): boolean =>
  !(w.keycloakId !== undefined && w.keycloakId.not === null && u.keycloakId === null);

/**
 * In-memory Prisma: the two calls the step issues, plus the ones the real
 * AuthService (local JWT validation) and PatService (findByPlaintext) issue,
 * so the end-to-end sequence below runs against the production code.
 */
type MemoryPrisma = RetirePrisma & {
  users: URow[];
  pats: PRow[];
  user: RetirePrisma['user'] & { findUnique: jest.Mock };
  personalAccessToken: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
};

function memoryPrisma(users: URow[], pats: PRow[]): MemoryPrisma {
  const self: MemoryPrisma = {
    users,
    pats,
    user: {
      count: jest.fn(async ({ where }: any) => users.filter((u) => isLinked(u, where)).length),
      findUnique: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = users.filter((u) => isLinked(u, where));
        for (const u of rows) {
          if (data.tokenVersion) u.tokenVersion += data.tokenVersion.increment;
        }
        return { count: rows.length };
      }),
    },
    $executeRaw: jest.fn(async () => {
      // The PAT re-stamp: only tokens exactly one generation behind their linked owner.
      for (const p of pats) {
        const u = users.find((x) => x.id === p.userId);
        if (u && u.keycloakId !== null && p.tokenVersion === u.tokenVersion - 1)
          p.tokenVersion = u.tokenVersion;
      }
      return 0;
    }),
    $transaction: jest.fn(async (fn: any) => fn(self)),
    personalAccessToken: {
      // PatService.findByPlaintext: active, unexpired tokens with their user.
      findMany: jest.fn(async ({ where, include }: any) =>
        pats
          .filter((p) => {
            if (where.revokedAt === null && p.revokedAt !== null) return false;
            if (p.expiresAt && where.AND?.[0]?.OR?.[1]?.expiresAt?.gt >= p.expiresAt) return false;
            return true;
          })
          .map((p) =>
            include?.user
              ? { ...p, user: users.find((u) => u.id === p.userId) ?? null }
              : { id: p.id },
          ),
      ),
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
  } as MemoryPrisma;
  return self;
}

function row(id: string, extra: Partial<URow> = {}): URow {
  return {
    id,
    email: `${id}@example.com`,
    username: id,
    role: UserRole.STAFF,
    keycloakId: `kc-${id}`,
    password: null,
    forcePasswordChange: false,
    localLoginAllowed: false,
    tokenVersion: 0,
    isActive: true,
    firstName: 'F',
    lastName: 'L',
    ...extra,
  };
}
const pat = (id: string, userId: string, extra: Partial<PRow> = {}): PRow => ({
  id,
  userId,
  tokenHash: 'hash',
  revokedAt: null,
  expiresAt: null,
  workspaceId: null,
  tokenVersion: 0,
  ...extra,
});

/** Fictional rows as the OLD release left them. */
function fixture() {
  const users: URow[] = [
    // Linked rows that kept a local password: pre-squatted (or simply legacy).
    row('u-squatted', { password: 'hash-planted', forcePasswordChange: true }),
    row('u-legacy', { password: 'hash-old' }),
    // Linked, no password: an ordinary SSO user.
    row('u-sso'),
    // Operator-created local account, pre-linked, flagged.
    row('u-oplocal', { password: 'hash-op', localLoginAllowed: true, tokenVersion: 3 }),
    // Never linked: untouched.
    row('u-local', { keycloakId: null, password: 'hash-local' }),
  ];
  const pats: PRow[] = [
    pat('pat-squat', 'u-squatted'),
    pat('pat-sso', 'u-sso'),
    pat('pat-local', 'u-local'),
  ];
  return memoryPrisma(users, pats);
}

const by = (prisma: ReturnType<typeof fixture>, id: string) =>
  prisma.users.find((u) => u.id === id)!;
const snapshot = (prisma: ReturnType<typeof fixture>) => ({
  users: prisma.users.map((u) => ({ ...u })),
  pats: prisma.pats.map((p) => ({ ...p })),
});
const SENSITIVE = /u-|pat-|kc-|hash|@|\//;

describe('countLinked / applyRetirement', () => {
  it('counts every row with a keycloakId and nothing else', async () => {
    expect(await countLinked(fixture())).toBe(4);
    expect(await countLinked(memoryPrisma([row('u-local', { keycloakId: null })], []))).toBe(0);
  });

  it('bumps tokenVersion on exactly the linked rows, in one user UPDATE, and touches nothing else', async () => {
    const prisma = fixture();
    const before = snapshot(prisma);
    expect(await applyRetirement(prisma)).toBe(4);
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { keycloakId: { not: null } },
      data: { tokenVersion: { increment: 1 } },
    });

    for (const was of before.users) {
      const now = by(prisma, was.id);
      // Only the generation moves, and only on linked rows.
      expect(now).toEqual({ ...was, tokenVersion: was.tokenVersion + (was.keycloakId ? 1 : 0) });
    }
    expect(by(prisma, 'u-squatted')).toMatchObject({ password: 'hash-planted', tokenVersion: 1 });
    expect(by(prisma, 'u-oplocal')).toMatchObject({ localLoginAllowed: true, tokenVersion: 4 });
    expect(by(prisma, 'u-local').tokenVersion).toBe(0);
    // No PAT is revoked or read; each linked owner's PATs follow the new generation.
    expect(prisma.pats.map((p) => ({ ...p, tokenVersion: 0 }))).toEqual(
      before.pats.map((p) => ({ ...p, tokenVersion: 0 })),
    );
    for (const p of prisma.pats)
      expect(p.tokenVersion).toBe(by(prisma, p.userId).keycloakId ? 1 : 0);
    expect(prisma.personalAccessToken.findMany).not.toHaveBeenCalled();
    expect(prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
  });
});

describe('PAT re-stamp scope', () => {
  it('re-stamps a token orphaned by the link bump but leaves one an earlier bump killed dead', async () => {
    const prisma = memoryPrisma(
      [row('u-a', { tokenVersion: 4 })],
      [
        // Minted at v3, killed by the earlier bump to v4: must stay dead.
        pat('pat-dead', 'u-a', { tokenVersion: 3 }),
        // Current at v4: orphaned by this run's bump to v5: re-stamped.
        pat('pat-orphan', 'u-a', { tokenVersion: 4 }),
      ],
    );
    await applyRetirement(prisma);
    expect(prisma.users[0].tokenVersion).toBe(5);
    expect(prisma.pats.find((p) => p.id === 'pat-dead')!.tokenVersion).toBe(3);
    expect(prisma.pats.find((p) => p.id === 'pat-orphan')!.tokenVersion).toBe(5);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('runRetirement (the CLI flow)', () => {
  it('dry run writes nothing and prints the count it would bump', async () => {
    const prisma = fixture();
    const before = snapshot(prisma);
    const lines: string[] = [];
    const result = await runRetirement(prisma, { apply: false, log: (l) => void lines.push(l) });
    expect(result).toEqual({ applied: false, linkedCount: 4, bumped: 0 });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
    expect(snapshot(prisma)).toEqual(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/DRY RUN.*would be bumped: 4; no rows changed/);
    // Counts only: no id, email, name, hash or path on stdout.
    expect(lines[0]).not.toMatch(SENSITIVE);
  });

  it('apply bumps exactly the linked rows and prints counts only', async () => {
    const prisma = fixture();
    const lines: string[] = [];
    const result = await runRetirement(prisma, { apply: true, log: (l) => void lines.push(l) });
    expect(result).toEqual({ applied: true, linkedCount: 4, bumped: 4 });
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.users.map((u) => [u.id, u.tokenVersion])).toEqual([
      ['u-squatted', 1],
      ['u-legacy', 1],
      ['u-sso', 1],
      ['u-oplocal', 4],
      ['u-local', 0],
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/APPLY.*SSO-linked rows: 4; session generations bumped: 4/);
    expect(lines[0]).not.toMatch(SENSITIVE);
  });
});

/**
 * The release sequence against the real AuthService and PatService: the OLD
 * release linked rows without bumping their generation; a pre-release local
 * JWT (no `ver` claim) still opens a linked account; the instance upgrades;
 * the script runs. Afterwards that JWT is refused, a session issued now is
 * accepted, an agent PAT keeps authenticating, and an unlinked row is not
 * logged out.
 */
describe('end to end: pre-release sessions on rows linked under the old release', () => {
  const SECRET = 'retire-spec-only';

  async function build() {
    const linked = row('u-linked');
    const agentPat = `${PAT_PREFIX}agent-token`;
    const unlinked = row('u-unlinked', {
      keycloakId: null,
      password: await bcrypt.hash('Local-Secret-1', 4),
    });
    const prisma = memoryPrisma(
      [linked, unlinked],
      [pat('pat-agent', 'u-linked', { tokenHash: await bcrypt.hash(agentPat, 4) })],
    );
    const usersService = new UsersService(prisma as any);
    const config = new ConfigService({ JWT_SECRET: SECRET });
    const jwt = new JwtService({ secret: SECRET });
    const membership = {
      listActiveWorkspaces: jest.fn(async () => []),
      // PO-231: the session fence (locks the effective workspace row; proven
      // on PostgreSQL) passes through here.
      withSessionFence: jest.fn(async (_user: unknown, sign: (ws: string) => unknown) =>
        sign('bootstrap'),
      ),
    };
    const auth = new AuthService(
      usersService,
      jwt,
      config,
      prisma as any,
      {} as any,
      membership as any,
    );
    const patService = new PatService(prisma as any, membership as any);
    // Minted under the old release: no `ver` claim at all (reads as 0).
    const oldJwt = (u: URow) =>
      jwt.sign({ sub: u.id, email: u.email, role: u.role, username: u.username });
    return { prisma, auth, jwt, patService, linked, unlinked, agentPat, oldJwt };
  }

  it('after apply an old JWT for a linked row is refused; the agent PAT and an unlinked session survive', async () => {
    const t = await build();
    const linkedJwt = t.oldJwt(t.linked);
    const unlinkedJwt = t.oldJwt(t.unlinked);
    // Before the step: the pre-release session still opens the linked account.
    await expect(t.auth.validateJwtPayload(t.jwt.verify(linkedJwt))).resolves.toMatchObject({
      id: 'u-linked',
    });

    const lines: string[] = [];
    const result = await runRetirement(t.prisma, { apply: true, log: (l) => void lines.push(l) });
    expect(result).toEqual({ applied: true, linkedCount: 1, bumped: 1 });

    await expect(t.auth.validateJwtPayload(t.jwt.verify(linkedJwt))).rejects.toThrow(
      UnauthorizedException,
    );
    expect(t.linked).toMatchObject({ tokenVersion: 1, keycloakId: 'kc-u-linked', password: null });
    // The agent / integration PAT on the linked row still authenticates.
    await expect(t.patService.findByPlaintext(t.agentPat)).resolves.toMatchObject({
      user: { id: 'u-linked' },
    });
    expect(t.prisma.pats[0].revokedAt).toBeNull();
    // A session issued now is accepted.
    const fresh = await t.auth.generateTokenForUser(t.linked as any);
    await expect(
      t.auth.validateJwtPayload(t.jwt.verify(fresh.access_token)),
    ).resolves.toMatchObject({ id: 'u-linked' });
    // The never-linked row is not logged out and keeps its password login.
    expect(t.unlinked.tokenVersion).toBe(0);
    await expect(t.auth.validateJwtPayload(t.jwt.verify(unlinkedJwt))).resolves.toMatchObject({
      id: 'u-unlinked',
    });
    for (const line of lines) expect(line).not.toMatch(SENSITIVE);
  });

  it('a dry run leaves the old JWT working and writes nothing to the database', async () => {
    const t = await build();
    const linkedJwt = t.oldJwt(t.linked);
    const lines: string[] = [];
    const result = await runRetirement(t.prisma, { apply: false, log: (l) => void lines.push(l) });
    expect(result).toEqual({ applied: false, linkedCount: 1, bumped: 0 });
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
    await expect(t.auth.validateJwtPayload(t.jwt.verify(linkedJwt))).resolves.toMatchObject({
      id: 'u-linked',
    });
    await expect(t.patService.findByPlaintext(t.agentPat)).resolves.not.toBeNull();
  });
});
