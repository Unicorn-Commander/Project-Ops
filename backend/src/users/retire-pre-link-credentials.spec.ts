import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import {
  RetirePrisma,
  applyRetirement,
  buildRecord,
  parseRecord,
  planRetirement,
  runRetirement,
  undoRetirement,
} from './retire-pre-link-credentials';
import { AuthService } from '../auth/auth.service';
import { PatService } from '../auth/pat/pat.service';
import { PAT_PREFIX } from '../auth/pat/pat.constants';
import { UsersService } from './users.service';

/**
 * The release step (scripts/retire-pre-link-credentials.ts) for rows that
 * were SSO-linked BEFORE the link started clearing the password and retiring
 * sessions and tokens. A linked row that still holds a local password (the
 * pre-squat signature) loses the password, its JWT generation and every PAT;
 * every other linked row gets a generation bump only. Dry run by default;
 * counts only on stdout; the PAT revocations can be undone from the record.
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
};

const userMatches = (u: URow, w: any): boolean => {
  if (w.id !== undefined && u.id !== w.id) return false;
  if (w.keycloakId !== undefined && w.keycloakId.not === null && u.keycloakId === null) {
    return false;
  }
  if (w.password !== undefined && w.password.not === null && u.password === null) return false;
  if (w.localLoginAllowed !== undefined && u.localLoginAllowed !== w.localLoginAllowed) {
    return false;
  }
  return true;
};
const sameInstant = (a: Date | null, b: Date | null) =>
  a === null || b === null ? a === b : a.getTime() === b.getTime();
const patMatches = (p: PRow, w: any): boolean => {
  if (w.id !== undefined && !w.id.in.includes(p.id)) return false;
  if (w.userId !== undefined && !w.userId.in.includes(p.userId)) return false;
  if (w.revokedAt !== undefined && !sameInstant(p.revokedAt, w.revokedAt)) return false;
  if (w.AND) {
    // PatService.findByPlaintext: OR [{expiresAt: null}, {expiresAt: {gt: now}}]
    for (const c of w.AND) {
      if (c.OR && !c.OR.some((o: any) => o.expiresAt === null && p.expiresAt === null)) {
        if (!(p.expiresAt && p.expiresAt > c.OR[1].expiresAt.gt)) return false;
      }
    }
  }
  return true;
};

/**
 * In-memory Prisma: the query shapes the step issues, plus the ones the real
 * AuthService (local JWT validation) and PatService (findByPlaintext) issue,
 * so the end-to-end sequence below runs against the production code.
 */
type MemoryPrisma = RetirePrisma & {
  users: URow[];
  pats: PRow[];
  user: RetirePrisma['user'] & { findUnique: jest.Mock };
  personalAccessToken: RetirePrisma['personalAccessToken'] & { update: jest.Mock };
};

function memoryPrisma(users: URow[], pats: PRow[]): MemoryPrisma {
  const prisma: MemoryPrisma = {
    users,
    pats,
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        users.filter((u) => userMatches(u, where)).map((u) => ({ id: u.id })),
      ),
      findUnique: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = users.filter((u) => userMatches(u, where));
        for (const u of rows) {
          if ('password' in data) u.password = data.password;
          if ('forcePasswordChange' in data) u.forcePasswordChange = data.forcePasswordChange;
          if ('localLoginAllowed' in data) u.localLoginAllowed = data.localLoginAllowed;
          if (data.tokenVersion) u.tokenVersion += data.tokenVersion.increment;
        }
        return { count: rows.length };
      }),
    },
    personalAccessToken: {
      findMany: jest.fn(async ({ where, include }: any) =>
        pats
          .filter((p) => patMatches(p, where))
          .map((p) =>
            include?.user
              ? { ...p, user: users.find((u) => u.id === p.userId) ?? null }
              : { id: p.id },
          ),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = pats.filter((p) => patMatches(p, where));
        rows.forEach((p) => Object.assign(p, data));
        return { count: rows.length };
      }),
      update: jest.fn(async () => ({})),
    },
    // Interactive transaction: a throw inside rolls every row back.
    $transaction: jest.fn(async (fn: any) => {
      const uSnap = users.map((u) => ({ ...u }));
      const pSnap = pats.map((p) => ({ ...p }));
      try {
        return await fn(prisma);
      } catch (err) {
        users.forEach((u, i) => Object.assign(u, uSnap[i]));
        pats.forEach((p, i) => Object.assign(p, pSnap[i]));
        throw err;
      }
    }),
  };
  return prisma;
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
  ...extra,
});

/** Fictional rows as the OLD release left them. */
function fixture() {
  const users: URow[] = [
    // Linked rows that kept a local password: pre-squatted (or simply legacy).
    row('squatted', { password: 'hash-planted', forcePasswordChange: true }),
    row('legacy', { password: 'hash-old' }),
    // Linked, no password: an ordinary SSO user.
    row('sso'),
    // Operator-created local account, pre-linked, flagged: keeps its password.
    row('oplocal', { password: 'hash-op', localLoginAllowed: true, tokenVersion: 3 }),
    // Never linked: untouched, password and all.
    row('local', { keycloakId: null, password: 'hash-local' }),
  ];
  const pats: PRow[] = [
    pat('pat-squat-1', 'squatted'),
    pat('pat-squat-2', 'squatted'),
    pat('pat-squat-old', 'squatted', { revokedAt: new Date('2026-01-01T00:00:00.000Z') }),
    pat('pat-legacy', 'legacy'),
    pat('pat-sso', 'sso'),
    pat('pat-oplocal', 'oplocal'),
    pat('pat-local', 'local'),
  ];
  return memoryPrisma(users, pats);
}

const by = (prisma: ReturnType<typeof fixture>, id: string) =>
  prisma.users.find((u) => u.id === id)!;
const patBy = (prisma: ReturnType<typeof fixture>, id: string) =>
  prisma.pats.find((p) => p.id === id)!;
const STAMP = new Date('2026-11-17T18:00:00.000Z');

function io() {
  const files = new Map<string, string>();
  const lines: string[] = [];
  const events: string[] = [];
  return {
    files,
    lines,
    events,
    readFile: (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`no such file: ${p}`);
      return v;
    },
    fileExists: (p: string) => files.has(p),
    createRecord: (p: string, c: string) => {
      events.push('create');
      if (files.has(p)) throw new Error(`EEXIST: ${p}`);
      files.set(p, c);
    },
    finalizeRecord: (p: string, c: string) => {
      events.push('finalize');
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
      files.set(p, c);
    },
    log: (l: string) => void lines.push(l),
  };
}

describe('planRetirement', () => {
  it('classes linked rows with a surviving password as (a), every other linked row as (b)', async () => {
    const plan = await planRetirement(fixture());
    expect(plan.linkedCount).toBe(4);
    expect(plan.credentialIds.sort()).toEqual(['legacy', 'squatted']);
    expect(plan.sessionIds.sort()).toEqual(['oplocal', 'sso']);
    // Only the ACTIVE PATs of class (a) rows.
    expect(plan.patIds.sort()).toEqual(['pat-legacy', 'pat-squat-1', 'pat-squat-2']);
  });

  it('never reads a password hash: id-only selects', async () => {
    const prisma = fixture();
    await planRetirement(prisma);
    for (const call of (prisma.user.findMany as jest.Mock).mock.calls) {
      expect(call[0].select).toEqual({ id: true });
    }
  });

  it('is empty on an instance with no linked row, without reading tokens', async () => {
    const prisma = memoryPrisma([row('local', { keycloakId: null, password: 'h' })], []);
    expect(await planRetirement(prisma)).toEqual({
      linkedCount: 0,
      credentialIds: [],
      sessionIds: [],
      patIds: [],
    });
    expect(prisma.personalAccessToken.findMany).not.toHaveBeenCalled();
  });
});

describe('applyRetirement / undoRetirement', () => {
  it('(a) clears the password, bumps the generation, revokes the PATs; (b) bumps only; one transaction', async () => {
    const prisma = fixture();
    const plan = await planRetirement(prisma);
    const changes = await applyRetirement(prisma, plan, STAMP);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(changes.credentialIds.sort()).toEqual(['legacy', 'squatted']);
    expect(changes.sessionIds.sort()).toEqual(['oplocal', 'sso']);
    expect(changes.patIds.sort()).toEqual(['pat-legacy', 'pat-squat-1', 'pat-squat-2']);

    expect(by(prisma, 'squatted')).toMatchObject({
      password: null,
      forcePasswordChange: false,
      tokenVersion: 1,
      keycloakId: 'kc-squatted',
    });
    expect(by(prisma, 'legacy')).toMatchObject({ password: null, tokenVersion: 1 });
    expect(by(prisma, 'sso')).toMatchObject({ password: null, tokenVersion: 1 });
    // The operator-created local account keeps its password and flag.
    expect(by(prisma, 'oplocal')).toMatchObject({
      password: 'hash-op',
      localLoginAllowed: true,
      tokenVersion: 4,
    });
    // The never-linked row is untouched.
    expect(by(prisma, 'local')).toMatchObject({ password: 'hash-local', tokenVersion: 0 });

    for (const id of ['pat-squat-1', 'pat-squat-2', 'pat-legacy']) {
      expect(patBy(prisma, id).revokedAt).toEqual(STAMP);
    }
    // A PAT revoked earlier keeps its own stamp; class (b) and local PATs survive.
    expect(patBy(prisma, 'pat-squat-old').revokedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    for (const id of ['pat-sso', 'pat-oplocal', 'pat-local']) {
      expect(patBy(prisma, id).revokedAt).toBeNull();
    }

    // A second run finds no class (a) row and only bumps again.
    const again = await planRetirement(prisma);
    expect(again.credentialIds).toEqual([]);
    expect(again.sessionIds.sort()).toEqual(['legacy', 'oplocal', 'squatted', 'sso']);
  });

  it('skips and does not record a row that changed between plan and apply', async () => {
    const prisma = fixture();
    const plan = await planRetirement(prisma);
    // The operator flagged `legacy` as a local account in between; `sso` was unlinked.
    by(prisma, 'legacy').localLoginAllowed = true;
    by(prisma, 'sso').keycloakId = null;
    const changes = await applyRetirement(prisma, plan, STAMP);
    expect(changes.credentialIds).toEqual(['squatted']);
    expect(changes.sessionIds).toEqual(['oplocal']);
    expect(changes.patIds.sort()).toEqual(['pat-squat-1', 'pat-squat-2']);
    expect(by(prisma, 'legacy')).toMatchObject({ password: 'hash-old', tokenVersion: 0 });
    expect(patBy(prisma, 'pat-legacy').revokedAt).toBeNull();
    expect(by(prisma, 'sso').tokenVersion).toBe(0);
  });

  it("undo restores only the PATs still carrying this run's stamp, nothing else", async () => {
    const prisma = fixture();
    const changes = await applyRetirement(prisma, await planRetirement(prisma), STAMP);
    // The user revoked one of them again since (a different stamp).
    patBy(prisma, 'pat-squat-2').revokedAt = new Date('2026-11-18T00:00:00.000Z');
    expect(await undoRetirement(prisma, changes.patIds, STAMP)).toBe(2);
    expect(patBy(prisma, 'pat-squat-1').revokedAt).toBeNull();
    expect(patBy(prisma, 'pat-legacy').revokedAt).toBeNull();
    expect(patBy(prisma, 'pat-squat-2').revokedAt).toEqual(new Date('2026-11-18T00:00:00.000Z'));
    // Password and generation stay retired.
    expect(by(prisma, 'squatted')).toMatchObject({ password: null, tokenVersion: 1 });
    expect(await undoRetirement(prisma, [], STAMP)).toBe(0);
  });

  it('a throw inside the transaction rolls every row and token back', async () => {
    const prisma = fixture();
    const plan = await planRetirement(prisma);
    await expect(
      applyRetirement(prisma, plan, STAMP, () => {
        throw new Error('disk full');
      }),
    ).rejects.toThrow('disk full');
    expect(by(prisma, 'squatted')).toMatchObject({ password: 'hash-planted', tokenVersion: 0 });
    expect(by(prisma, 'sso').tokenVersion).toBe(0);
    expect(patBy(prisma, 'pat-squat-1').revokedAt).toBeNull();
  });
});

describe('runRetirement (the CLI flow)', () => {
  it('dry run changes nothing, writes the planned ids, prints counts only', async () => {
    const prisma = fixture();
    const { files, lines, events, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    const result = await runRetirement(prisma, {
      apply: false,
      outFile: '/tmp/plan.json',
      now: () => STAMP,
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(result).toMatchObject({
      mode: 'retire',
      applied: false,
      linkedCount: 4,
      credentialCount: 2,
      sessionCount: 2,
      patCount: 3,
      credentialChanged: 0,
      sessionChanged: 0,
      patChanged: 0,
    });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(events).toEqual(['create']);
    const record = parseRecord(files.get('/tmp/plan.json')!);
    expect(record).toMatchObject({
      applied: false,
      revokedAt: null,
      generatedAt: STAMP.toISOString(),
    });
    expect(record.credentialIds.sort()).toEqual(['legacy', 'squatted']);
    expect(record.sessionIds.sort()).toEqual(['oplocal', 'sso']);
    expect(record.patIds.sort()).toEqual(['pat-legacy', 'pat-squat-1', 'pat-squat-2']);
    // Counts only: no id, no email, no name, no hash on stdout.
    for (const line of lines) {
      expect(line).not.toMatch(/squatted|legacy|oplocal|pat-|kc-|hash|@/);
    }
    expect(lines.join('\n')).toMatch(
      /SSO-linked rows: 4; with a surviving local password .*: 2; sessions only: 2; active PATs to revoke: 3/,
    );
  });

  it('apply writes, records exactly what changed inside the transaction, and undo restores the PATs', async () => {
    const prisma = fixture();
    const { files, lines, events, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    const applied = await runRetirement(prisma, {
      apply: true,
      outFile: '/tmp/applied.json',
      now: () => STAMP,
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(applied).toMatchObject({
      mode: 'retire',
      applied: true,
      credentialChanged: 2,
      sessionChanged: 2,
      patChanged: 3,
    });
    // Record created before the transaction, finalized inside it.
    expect(events).toEqual(['create', 'finalize']);
    const record = parseRecord(files.get('/tmp/applied.json')!);
    expect(record.applied).toBe(true);
    expect(record.revokedAt).toBe(STAMP.toISOString());
    expect(record.patIds.sort()).toEqual(['pat-legacy', 'pat-squat-1', 'pat-squat-2']);
    expect(lines.join('\n')).toMatch(
      /passwords cleared and sessions retired: 2; .*PATs revoked: 3; sessions retired: 2/,
    );

    // Undo is a dry run without --apply ...
    const preview = await runRetirement(prisma, {
      apply: false,
      undoFile: '/tmp/applied.json',
      outFile: '/tmp/unused.json',
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(preview).toMatchObject({ mode: 'undo', applied: false, patCount: 3, patChanged: 0 });
    expect(patBy(prisma, 'pat-squat-1').revokedAt).toEqual(STAMP);
    expect(files.has('/tmp/unused.json')).toBe(false);

    // ... and restores the PATs with it; the password and generation stay retired.
    const restored = await runRetirement(prisma, {
      apply: true,
      undoFile: '/tmp/applied.json',
      outFile: '/tmp/unused.json',
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(restored).toMatchObject({ mode: 'undo', applied: true, patCount: 3, patChanged: 3 });
    for (const id of ['pat-legacy', 'pat-squat-1', 'pat-squat-2']) {
      expect(patBy(prisma, id).revokedAt).toBeNull();
    }
    expect(by(prisma, 'squatted')).toMatchObject({ password: null, tokenVersion: 1 });
    for (const line of lines) {
      expect(line).not.toMatch(/squatted|legacy|oplocal|pat-|kc-|hash|@/);
    }
  });

  it('the record is created before the transaction and finalized inside it; a failed finalize rolls back', async () => {
    const prisma = fixture();
    const t = io();
    const inner = prisma.$transaction as jest.Mock;
    prisma.$transaction = jest.fn(async (fn: any) => {
      t.events.push('tx-begin');
      try {
        return await inner(fn);
      } finally {
        t.events.push('tx-end');
      }
    });
    await expect(
      runRetirement(prisma, {
        apply: true,
        outFile: '/tmp/fail.json',
        readFile: t.readFile,
        fileExists: t.fileExists,
        createRecord: t.createRecord,
        finalizeRecord: () => {
          t.events.push('finalize');
          throw new Error('disk full');
        },
        log: t.log,
      }),
    ).rejects.toThrow('disk full');
    expect(t.events).toEqual(['create', 'tx-begin', 'finalize', 'tx-end']);
    expect(by(prisma, 'squatted')).toMatchObject({ password: 'hash-planted', tokenVersion: 0 });
    expect(patBy(prisma, 'pat-squat-1').revokedAt).toBeNull();
    // The file still holds the PLANNED, unapplied record: undo refuses it.
    expect(parseRecord(t.files.get('/tmp/fail.json')!).applied).toBe(false);
  });

  it('refuses an existing --out file before reading or writing the database', async () => {
    const prisma = fixture();
    const { files, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    files.set('/tmp/taken.json', "someone else's file");
    await expect(
      runRetirement(prisma, {
        apply: true,
        outFile: '/tmp/taken.json',
        readFile,
        fileExists,
        createRecord,
        finalizeRecord,
        log,
      }),
    ).rejects.toThrow(/already exists/);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(files.get('/tmp/taken.json')).toBe("someone else's file");
    expect(by(prisma, 'squatted').password).toBe('hash-planted');
  });

  it('refuses to undo from a dry-run record or a malformed file', async () => {
    const prisma = fixture();
    const { files, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    await runRetirement(prisma, {
      apply: false,
      outFile: '/tmp/dry.json',
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    const undo = (undoFile: string) =>
      runRetirement(prisma, {
        apply: true,
        undoFile,
        outFile: '/tmp/x.json',
        readFile,
        fileExists,
        createRecord,
        finalizeRecord,
        log,
      });
    await expect(undo('/tmp/dry.json')).rejects.toThrow(/dry run or an unfinished apply/);
    files.set('/tmp/bad.json', '{not json');
    await expect(undo('/tmp/bad.json')).rejects.toThrow(/not valid JSON/);
    files.set('/tmp/wrong.json', JSON.stringify({ kind: 'demote-global-admins', version: 1 }));
    await expect(undo('/tmp/wrong.json')).rejects.toThrow(/not a retire-pre-link-credentials/);
    files.set(
      '/tmp/ids.json',
      JSON.stringify({
        ...buildRecord(true, { credentialIds: [], sessionIds: [], patIds: [''] }, STAMP),
      }),
    );
    await expect(undo('/tmp/ids.json')).rejects.toThrow(/non-empty strings/);
    files.set(
      '/tmp/stamp.json',
      JSON.stringify({
        ...buildRecord(true, { credentialIds: [], sessionIds: [], patIds: [] }, STAMP),
        revokedAt: 'yesterday',
      }),
    );
    await expect(undo('/tmp/stamp.json')).rejects.toThrow(/revokedAt/);
    expect(prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * The reviewer's sequence, against the real AuthService and PatService:
 * the OLD release linked a squatted row and kept the password; the attacker
 * holds a JWT (no `ver` claim) and a PAT; the instance upgrades; the script
 * runs. Afterwards the JWT is refused and the PAT resolves to nothing, while
 * a normal SSO user's PAT keeps working.
 */
describe('end to end: an account pre-squatted under the old release', () => {
  const SECRET = 'retire-spec-only';

  async function build() {
    const victim = row('victim', { password: await bcrypt.hash('Planted-Secret-1', 4) });
    const honest = row('honest');
    const attackerPat = `${PAT_PREFIX}attacker-token`;
    const honestPat = `${PAT_PREFIX}honest-token`;
    const users = [victim, honest];
    const pats = [
      pat('pat-attacker', 'victim', { tokenHash: await bcrypt.hash(attackerPat, 4) }),
      pat('pat-honest', 'honest', { tokenHash: await bcrypt.hash(honestPat, 4) }),
    ];
    const prisma = memoryPrisma(users, pats);
    const usersService = new UsersService(prisma as any);
    const config = new ConfigService({ JWT_SECRET: SECRET });
    const jwt = new JwtService({ secret: SECRET });
    const membership = { listActiveWorkspaces: jest.fn(async () => []) };
    const auth = new AuthService(
      usersService,
      jwt,
      config,
      prisma as any,
      {} as any,
      membership as any,
    );
    const patService = new PatService(prisma as any, membership as any);
    return { prisma, auth, jwt, patService, victim, honest, attackerPat, honestPat };
  }

  it('after the script the attacker JWT is refused and the PAT revoked; the honest PAT survives', async () => {
    const t = await build();
    // Minted under the old release: no `ver` claim at all.
    const attackerJwt = t.jwt.sign({
      sub: t.victim.id,
      email: t.victim.email,
      role: t.victim.role,
      username: t.victim.username,
    });
    // Before the step: the old session and token both still open the account.
    await expect(t.auth.validateJwtPayload(t.jwt.verify(attackerJwt))).resolves.toMatchObject({
      id: 'victim',
    });
    await expect(t.patService.findByPlaintext(t.attackerPat)).resolves.toMatchObject({
      user: { id: 'victim' },
    });

    const io_ = io();
    const result = await runRetirement(t.prisma, {
      apply: true,
      outFile: '/tmp/release.json',
      ...io_,
    });
    expect(result).toMatchObject({ credentialChanged: 1, sessionChanged: 1, patChanged: 1 });

    await expect(t.auth.validateJwtPayload(t.jwt.verify(attackerJwt))).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(t.patService.findByPlaintext(t.attackerPat)).resolves.toBeNull();
    await expect(
      t.auth.login({ email: t.victim.email, password: 'Planted-Secret-1' }),
    ).rejects.toThrow(UnauthorizedException);
    expect(t.victim).toMatchObject({ password: null, tokenVersion: 1, keycloakId: 'kc-victim' });

    // The honest SSO user: one re-login (their old local JWT is refused too),
    // their PAT keeps working.
    expect(t.honest.tokenVersion).toBe(1);
    await expect(t.patService.findByPlaintext(t.honestPat)).resolves.toMatchObject({
      user: { id: 'honest' },
    });
    // A session issued now is accepted.
    const fresh = await t.auth.generateTokenForUser(t.victim as any);
    await expect(
      t.auth.validateJwtPayload(t.jwt.verify(fresh.access_token)),
    ).resolves.toMatchObject({
      id: 'victim',
    });
    for (const line of io_.lines) expect(line).not.toMatch(/victim|honest|pat-|kc-|@/);
  });

  it('a dry run leaves the attacker JWT and PAT working and writes nothing to the database', async () => {
    const t = await build();
    const attackerJwt = t.jwt.sign({ sub: t.victim.id, email: t.victim.email });
    const io_ = io();
    const result = await runRetirement(t.prisma, {
      apply: false,
      outFile: '/tmp/dry.json',
      ...io_,
    });
    expect(result).toMatchObject({
      applied: false,
      credentialCount: 1,
      patCount: 1,
      patChanged: 0,
    });
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.personalAccessToken.updateMany).not.toHaveBeenCalled();
    await expect(t.auth.validateJwtPayload(t.jwt.verify(attackerJwt))).resolves.toMatchObject({
      id: 'victim',
    });
    await expect(t.patService.findByPlaintext(t.attackerPat)).resolves.not.toBeNull();
    expect(io_.files.has('/tmp/dry.json')).toBe(true);
  });
});
