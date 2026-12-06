import { requestContext } from '../auth/web-app-session';
import { GoneException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuthService } from '../auth/auth.service';
import { MembershipService } from '../common/workspace/membership.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';
import { ProblemDocumentException } from '../common/http/problem-document';
import { ContactsService } from './contacts.service';
import { CONTACT_READ_SCALAR_SELECT } from '../common/contacts/contact-read-select';
import {
  CLIENT_INVITE_EXPIRED_MESSAGE,
  CLIENT_INVITE_TTL_DAYS_DEFAULT,
  assertClientInviteCurrent,
  buildClientInviteUrl,
  clientInviteExpiresAt,
  clientInviteTtlDays,
  isClientInviteExpired,
} from './client-invite';

function sha256(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

jest.mock('bcrypt', () => ({
  hash: jest.fn(async () => 'hashed-password'),
  compare: jest.fn(async () => true),
}));

const DAY = 24 * 60 * 60 * 1000;

function goneMessage(err: unknown): string {
  const body = (err as GoneException).getResponse();
  return typeof body === 'string' ? body : (body as { message: string }).message;
}

/**
 * PO-231: clientSignup locks the invite's workspace through the ONE lock set
 * (inside the GUC transaction) and signs the session under the session fence.
 * The REAL MembershipService runs both; this gives the doubles a lock
 * statement answer (every planned workspace an open row) and a root
 * `$transaction`. The lifecycle refusals are pinned in the PO-STATE-1 block
 * below and on PostgreSQL.
 */
function fencedMembership(prisma: any): MembershipService {
  const withWorkspace = prisma.withWorkspace;
  prisma.withWorkspace = jest.fn(async (ws: string, user: unknown, fn: (client: any) => unknown) =>
    withWorkspace(ws, user, (client: any) => fn(withWorkspaceLockDouble(client))),
  );
  prisma.membership.findMany ??= jest.fn(async () => []);
  withWorkspaceLockDouble(prisma);
  const membership = new MembershipService(prisma, {
    get: (_key: string, fallback?: unknown) => fallback,
  } as never);
  jest.spyOn(membership, 'listActiveWorkspaces').mockResolvedValue([]);
  return membership;
}

describe('client invite url and lifetime', () => {
  const originalTtl = process.env.CLIENT_INVITE_TTL_DAYS;
  const originalFrontend = process.env.FRONTEND_URL;

  afterEach(() => {
    if (originalTtl === undefined) delete process.env.CLIENT_INVITE_TTL_DAYS;
    else process.env.CLIENT_INVITE_TTL_DAYS = originalTtl;
    if (originalFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontend;
  });

  it('builds /auth/client-signup#token=<token>, no token in path or query', () => {
    const url = buildClientInviteUrl('https://portal.example', 'abc123');
    expect(url).toBe('https://portal.example/auth/client-signup#token=abc123');
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/auth/client-signup');
    expect(parsed.pathname).not.toContain('abc123');
    expect(parsed.search).toBe('');
    expect(parsed.hash).toBe('#token=abc123');
    expect(url).not.toContain('/auth/contact-signup/');
  });

  it('defaults the lifetime to 14 days and ignores unusable env values', () => {
    delete process.env.CLIENT_INVITE_TTL_DAYS;
    expect(clientInviteTtlDays()).toBe(CLIENT_INVITE_TTL_DAYS_DEFAULT);
    expect(clientInviteTtlDays('')).toBe(14);
    expect(clientInviteTtlDays('nope')).toBe(14);
    expect(clientInviteTtlDays('0')).toBe(14);
    expect(clientInviteTtlDays('-3')).toBe(14);
    expect(clientInviteTtlDays('7')).toBe(7);
    expect(clientInviteTtlDays(' 21 ')).toBe(21);
    expect(clientInviteTtlDays('14.9')).toBe(14);
    process.env.CLIENT_INVITE_TTL_DAYS = '3';
    expect(clientInviteTtlDays()).toBe(3);
  });

  it('expires on the 14-day boundary and treats a missing issue time as expired', () => {
    const sent = new Date('2026-01-01T00:00:00.000Z');
    expect(clientInviteExpiresAt(sent, 14).toISOString()).toBe('2026-01-15T00:00:00.000Z');
    expect(isClientInviteExpired(sent, new Date(sent.getTime() + 14 * DAY - 1), 14)).toBe(false);
    expect(isClientInviteExpired(sent, new Date(sent.getTime() + 14 * DAY), 14)).toBe(true);
    expect(isClientInviteExpired(null)).toBe(true);
    expect(isClientInviteExpired(undefined)).toBe(true);

    expect(() =>
      assertClientInviteCurrent(sent, new Date(sent.getTime() + 14 * DAY - 1), 14),
    ).not.toThrow();

    let caught: unknown;
    try {
      assertClientInviteCurrent(sent, new Date(sent.getTime() + 14 * DAY), 14);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GoneException);
    expect((caught as GoneException).getStatus()).toBe(410);
    expect(goneMessage(caught)).toBe(CLIENT_INVITE_EXPIRED_MESSAGE);
  });
});

describe('ContactsService.inviteToPortal', () => {
  const originalFrontend = process.env.FRONTEND_URL;

  afterEach(() => {
    if (originalFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontend;
  });

  it('emails the client-signup URL and replaces the previous token', async () => {
    process.env.FRONTEND_URL = 'https://portal.example';
    const started = Date.now();
    const oldHash = '0'.repeat(64); // a stored sha256, like a re-invited post-deploy invite
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const upsert = jest.fn(async (args: unknown) => args);
    const tx = {
      contact: {
        findUnique: jest.fn(async () => ({
          id: 'contact-1',
          firstName: 'Ada',
          lastName: 'Example',
          email: 'ada.example@example.com',
          userId: null,
          invitationToken: oldHash,
          invitationSentAt: new Date('2020-01-01T00:00:00.000Z'),
        })),
        update,
      },
      membership: { deleteMany, upsert },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_user: unknown, fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const emailService = { isConfigured: jest.fn(async () => false) };
    const svc = new ContactsService(
      {} as never,
      workspaceContext as never,
      emailService as never,
      {} as never,
    );

    const result = await svc.inviteToPortal('ws-1', { id: 'staff-1' } as never, 'contact-1');

    const written = update.mock.calls[0][0].data as {
      invitationToken: string;
      invitationSentAt: Date;
    };
    // PO-KEY-1: at rest the column holds the sha256 hex of the token that
    // rides in the emailed link (32-hex token -> 64-hex hash).
    const emailedToken = decodeURIComponent(result.invitationUrl.split('#token=')[1] as string);
    expect(emailedToken).toMatch(/^[0-9a-f]{32}$/);
    expect(written.invitationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(written.invitationToken).not.toBe(emailedToken);
    expect(written.invitationToken).toBe(sha256(emailedToken));
    expect(written.invitationToken).not.toBe(oldHash);
    expect(written.invitationSentAt.getTime()).toBeGreaterThanOrEqual(started);
    // PO-INVTOK-1: the API caller never receives the raw token, only the
    // copy-link URL (the invite UI needs the URL, not the bare credential).
    // PO-KEY-1: the URL carries the RAW token; the column stores its sha256.
    expect('invitationToken' in result).toBe(false);
    expect(result.invitationUrl).toBe(
      `https://portal.example/auth/client-signup#token=${emailedToken}`,
    );
    expect(result.invitationUrl).not.toContain('contact-signup');
    expect(result.emailSent).toBe(false);
    // Re-invite of a post-deploy invite: the stored previous value is a hash,
    // so the provisional row that must die is invite:<hash> (never a raw key).
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { userKey: `invite:${oldHash}`, workspaceId: 'ws-1' },
    });
    // PO-KEY-1: the provisional membership key is invite:<sha256(token)>,
    // never the raw token (memberships is a control-plane table, RLS-OFF).
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userKey_workspaceId: {
            userKey: `invite:${sha256(emailedToken)}`,
            workspaceId: 'ws-1',
          },
        },
      }),
    );
    expect(upsert.mock.calls[0][0]).not.toContain(`invite:${emailedToken}`);
    expect(JSON.stringify(upsert.mock.calls)).not.toContain(`invite:${emailedToken}`);
  });

  it('re-inviting a pre-deploy contact still deletes the legacy invite:<raw> row', async () => {
    process.env.FRONTEND_URL = 'https://portal.example';
    const legacyRaw = 'f'.repeat(32); // pre-deploy shape: raw 32-hex in the column
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const upsert = jest.fn(async () => ({}));
    const tx = {
      contact: {
        findUnique: jest.fn(async () => ({
          id: 'contact-legacy',
          firstName: 'Vera',
          lastName: 'Example',
          email: 'vera.example@example.com',
          userId: null,
          invitationToken: legacyRaw,
          invitationSentAt: new Date('2026-11-20T00:00:00.000Z'),
        })),
        update,
      },
      membership: { deleteMany, upsert },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_user: unknown, fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const emailService = { isConfigured: jest.fn(async () => false) };
    const svc = new ContactsService(
      {} as never,
      workspaceContext as never,
      emailService as never,
      {} as never,
    );

    await svc.inviteToPortal('ws-1', { id: 'staff-1' } as never, 'contact-legacy');

    // The legacy provisional row was keyed by the raw token; the re-invite must
    // delete THAT row (the new invite:<hash> row is a different key).
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { userKey: `invite:${legacyRaw}`, workspaceId: 'ws-1' },
    });
    expect(JSON.stringify(deleteMany.mock.calls)).not.toContain(`invite:${sha256(legacyRaw)}`);
  });

  it('returns the copy-link URL but never the raw invitation token (PO-INVTOK-1)', async () => {
    process.env.FRONTEND_URL = 'https://portal.example';
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
    const deleteMany = jest.fn(async () => ({ count: 0 }));
    const upsert = jest.fn(async () => ({}));
    const tx = {
      contact: {
        findUnique: jest.fn(async () => ({
          id: 'contact-2',
          firstName: 'Grace',
          lastName: 'Hopper',
          email: 'grace.example@example.com',
          userId: null,
          invitationToken: null,
          invitationSentAt: null,
        })),
        update,
      },
      membership: { deleteMany, upsert },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_user: unknown, fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const emailService = { isConfigured: jest.fn(async () => false) };
    const svc = new ContactsService(
      {} as never,
      workspaceContext as never,
      emailService as never,
      {} as never,
    );

    const result = await svc.inviteToPortal('ws-1', { id: 'staff-2' } as never, 'contact-2');

    expect('invitationToken' in result).toBe(false);
    // PO-KEY-1: the link carries the RAW 32-hex token; at rest the column
    // holds its 64-hex sha256. The two must differ (a hash is not the token).
    const written = (update.mock.calls[0][0].data as { invitationToken: string }).invitationToken;
    const emailedToken = decodeURIComponent(result.invitationUrl.split('#token=')[1] as string);
    expect(result.invitationUrl).toMatch(
      /^https:\/\/portal\.example\/auth\/client-signup#token=[0-9a-f]{32}$/,
    );
    expect(emailedToken).toMatch(/^[0-9a-f]{32}$/);
    expect(written).toMatch(/^[0-9a-f]{64}$/);
    expect(written).not.toBe(emailedToken);
    expect(written).toBe(sha256(emailedToken));
  });
});

describe('CONTACT_READ_SCALAR_SELECT on contact reads (PO-INVTOK-1)', () => {
  function row(): Record<string, unknown> {
    return {
      id: 'c-1',
      workspaceId: 'ws-1',
      firstName: 'Ada',
      lastName: 'Example',
      email: 'ada.example@example.com',
      invitationToken: 'live-secret-token',
      invitationSentAt: new Date('2026-11-01T00:00:00.000Z'),
      portalAccessEnabled: true,
      createdById: 'staff-1',
    };
  }

  // Emulate Prisma: only the scalar fields named in `select` come back.
  function project(args: { select?: Record<string, unknown> }): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(args.select ?? {})) {
      if (val === true) out[key] = row()[key];
      else out[key] = val;
    }
    return out;
  }

  function makeSvc(tx: Record<string, unknown>) {
    const workspaceContext = {
      runForUser: jest.fn(async (_user: unknown, fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const auditService = { log: jest.fn(async () => undefined) };
    return new ContactsService(
      {} as never,
      workspaceContext as never,
      { isConfigured: jest.fn(async () => false) } as never,
      auditService as never,
    );
  }

  it('never selects the token column in findOne/findAll and strips it from the payload', async () => {
    const findUnique = jest.fn(async (args: { select?: Record<string, unknown> }) => {
      const out = project(args);
      out.organization = null;
      out.createdBy = { id: 'staff-1', email: 'staff-1@example.com' };
      out._count = { projects: 0 };
      return out;
    });
    const findMany = jest.fn(async (args: { select?: Record<string, unknown> }) => [
      (() => {
        const out = project(args);
        out.organization = null;
        out.createdBy = { id: 'staff-1', email: 'staff-1@example.com' };
        out._count = { projects: 0 };
        return out;
      })(),
    ]);
    const count = jest.fn(async () => 1);
    const tx = { contact: { findUnique, findMany, count } };
    const svc = makeSvc(tx as never);

    const one = await svc.findOne('ws-1', { id: 'staff-1' } as never, 'c-1');
    const many = await svc.findAll('ws-1', { id: 'staff-1' } as never, {
      skip: 0,
      take: 50,
    });

    for (const args of [...findUnique.mock.calls, ...findMany.mock.calls]) {
      expect(args[0].select).not.toHaveProperty('invitationToken');
      expect(args[0].select).toMatchObject({ id: true, email: true });
    }

    expect('invitationToken' in one).toBe(false);
    expect('invitationToken' in many.data[0]).toBe(false);
    expect(JSON.stringify({ one, many })).not.toContain('live-secret-token');
    // The non-secret scalars still arrive, so the UI keeps working.
    expect(one).toMatchObject({ id: 'c-1', email: 'ada.example@example.com' });
    expect(many).toMatchObject({ total: 1, skip: 0, take: 50 });
  });

  it('keeps the token OUT of the stats read query', async () => {
    const findMany = jest.fn(async (args: { select?: Record<string, unknown> }) => [
      (() => {
        const out = project(args);
        out.projects = [];
        return out;
      })(),
    ]);
    const svc = makeSvc({ contact: { findMany } } as never);

    const stats = await svc.getContactStats('ws-1', { id: 'staff-1' } as never);

    expect(findMany.mock.calls[0][0].select).not.toHaveProperty('invitationToken');
    expect(JSON.stringify(stats)).not.toContain('live-secret-token');
    expect(stats.totalContacts).toBe(1);
  });

  it('never returns the token from the PATCH read-back (PO153-R2-1)', async () => {
    const findUnique = jest.fn(async (args: { select?: Record<string, unknown> }) => {
      const out = project(args);
      out.organization = null;
      out.createdBy = { id: 'staff-1', email: 'staff-1@example.com' };
      out._count = { projects: 0 };
      return out;
    });
    const findFirst = jest.fn(async () => null);
    const update = jest.fn(async (args: { select?: Record<string, unknown> }) => project(args));
    const svc = makeSvc({ contact: { findUnique, findFirst, update } } as never);

    const result = await svc.update('ws-1', { id: 'staff-1' } as never, 'c-1', {
      firstName: 'Ada',
    } as never);

    const updateArgs = update.mock.calls[0][0] as { select?: Record<string, unknown> };
    expect(updateArgs.select).not.toHaveProperty('invitationToken');
    expect('invitationToken' in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain('live-secret-token');
    // The non-secret scalars still arrive, so the PATCH response keeps working.
    expect(result).toMatchObject({ id: 'c-1', email: 'ada.example@example.com' });
  });

  it('never returns the token from the DELETE read-back (PO153-R2-2)', async () => {
    const findUnique = jest.fn(async (args: { select?: Record<string, unknown> }) => {
      const out = project(args);
      out.organization = null;
      out.createdBy = { id: 'staff-1', email: 'staff-1@example.com' };
      out._count = { projects: 0 };
      return out;
    });
    const update = jest.fn(async (args: { select?: Record<string, unknown> }) => project(args));
    const svc = makeSvc({ contact: { findUnique, update } } as never);

    const result = await svc.remove('ws-1', { id: 'staff-1' } as never, 'c-1');

    const updateArgs = update.mock.calls[0][0] as { select?: Record<string, unknown> };
    expect(updateArgs.select).not.toHaveProperty('invitationToken');
    expect('invitationToken' in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain('live-secret-token');
    expect(result).toMatchObject({ id: 'c-1', email: 'ada.example@example.com' });
  });

  it('pins the shared constant to the schema (PO153-R2-5)', () => {
    // The constant must be EXACTLY the model's scalar fields minus the
    // credential column: a field added to the Contact model later would widen
    // the read, so this fails until the select is reviewed.
    const scalarFields = Object.keys(Prisma.ContactScalarFieldEnum);
    const expected = Object.fromEntries(
      scalarFields.filter((field) => field !== 'invitationToken').map((field) => [field, true]),
    );
    expect(CONTACT_READ_SCALAR_SELECT).toEqual(expected);
    for (const field of ['id', 'firstName', 'lastName', 'email', 'company', 'isActive']) {
      expect(CONTACT_READ_SCALAR_SELECT).toHaveProperty(field, true);
    }
  });
});

describe('AuthService.clientSignup invite lifetime', () => {
  const originalTtl = process.env.CLIENT_INVITE_TTL_DAYS;

  afterEach(() => {
    if (originalTtl === undefined) delete process.env.CLIENT_INVITE_TTL_DAYS;
    else process.env.CLIENT_INVITE_TTL_DAYS = originalTtl;
  });

  function makeAuth(tx: {
    contact: { findUnique: jest.Mock; update?: jest.Mock };
    user: { create: jest.Mock };
    membership?: { upsert: jest.Mock; deleteMany: jest.Mock };
  }) {
    const prisma = {
      membership: { findFirst: jest.fn(async () => ({ workspaceId: 'ws-1' })) },
      withWorkspace: jest.fn(
        async (_ws: string, _user: unknown, fn: (client: typeof tx) => unknown) => fn(tx),
      ),
    };
    const jwt = { sign: jest.fn(() => 'signed-session') };
    const membershipService = fencedMembership(prisma);
    const auth = new AuthService(
      {} as never,
      jwt as never,
      { get: () => undefined } as never,
      prisma as never,
      {} as never,
      membershipService as never,
    );
    return { auth, jwt };
  }

  function contact(invitationSentAt: Date | null) {
    return {
      id: 'contact-1',
      email: 'pat.example@example.com',
      firstName: 'Pat',
      lastName: 'Example',
      userId: null,
      invitationSentAt,
    };
  }

  const dto = { password: 'correct-horse', confirmPassword: 'correct-horse' };

  it('returns 410 and does not create a user once the invite is past 14 days', async () => {
    delete process.env.CLIENT_INVITE_TTL_DAYS;
    const userCreate = jest.fn();
    const { auth } = makeAuth({
      contact: { findUnique: jest.fn(async () => contact(new Date(Date.now() - 15 * DAY))) },
      user: { create: userCreate },
    });

    let caught: unknown;
    try {
      await auth.clientSignup('tok-expired', dto as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GoneException);
    expect((caught as GoneException).getStatus()).toBe(410);
    expect(goneMessage(caught)).toBe(CLIENT_INVITE_EXPIRED_MESSAGE);
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('honors CLIENT_INVITE_TTL_DAYS and rejects an undated token', async () => {
    process.env.CLIENT_INVITE_TTL_DAYS = '2';
    const shortCreate = jest.fn();
    const { auth: shortAuth } = makeAuth({
      contact: { findUnique: jest.fn(async () => contact(new Date(Date.now() - 3 * DAY))) },
      user: { create: shortCreate },
    });
    await expect(shortAuth.clientSignup('tok-short', dto as never)).rejects.toBeInstanceOf(
      GoneException,
    );
    expect(shortCreate).not.toHaveBeenCalled();

    const undatedCreate = jest.fn();
    const { auth: undatedAuth } = makeAuth({
      contact: { findUnique: jest.fn(async () => contact(null)) },
      user: { create: undatedCreate },
    });
    await expect(undatedAuth.clientSignup('tok-undated', dto as never)).rejects.toBeInstanceOf(
      GoneException,
    );
    expect(undatedCreate).not.toHaveBeenCalled();
  });

  it('creates the account when the invite is still inside the window', async () => {
    delete process.env.CLIENT_INVITE_TTL_DAYS;
    const created = {
      id: 'user-1',
      email: 'pat.example@example.com',
      username: 'pat.example@example.com',
      firstName: 'Pat',
      lastName: 'Example',
      role: 'CLIENT',
    };
    const userCreate = jest.fn(async () => created);
    const { auth } = makeAuth({
      contact: {
        findUnique: jest.fn(async () => contact(new Date())),
        update: jest.fn(async () => ({})),
      },
      user: { create: userCreate },
      membership: {
        upsert: jest.fn(async () => ({})),
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
    });

    const result = await auth.clientSignup('tok-fresh', dto as never);
    expect(userCreate).toHaveBeenCalled();
    expect(result.access_token).toBe('signed-session');
  });
});

describe('AuthService.clientSignup PO-KEY-1 stored hashed token', () => {
  function makeAuth(tx: {
    contact: { findUnique: jest.Mock; update?: jest.Mock };
    user: { create: jest.Mock };
    membership?: { upsert: jest.Mock; deleteMany: jest.Mock };
  }) {
    const prisma = {
      membership: { findFirst: jest.fn(async () => ({ workspaceId: 'ws-1' })) },
      withWorkspace: jest.fn(
        async (_ws: string, _user: unknown, fn: (client: typeof tx) => unknown) => fn(tx),
      ),
    };
    const jwt = { sign: jest.fn(() => 'signed-session') };
    const membershipService = fencedMembership(prisma);
    const auth = new AuthService(
      {} as never,
      jwt as never,
      { get: () => undefined } as never,
      prisma as never,
      {} as never,
      membershipService as never,
    );
    return { auth, jwt };
  }

  // Emulates the token column: the row answers a findUnique only when the
  // presented value equals what is STORED (sha256Hex(raw) after this fix,
  // the raw value on a pre-deploy legacy row).
  function contactLookup(stored: string) {
    return jest.fn(async (args: { where: Record<string, unknown> }) => {
      if (args.where.invitationToken === stored) {
        return {
          id: 'contact-1',
          email: 'pat.example@example.com',
          firstName: 'Pat',
          lastName: 'Example',
          userId: null,
          invitationSentAt: new Date(),
        };
      }
      return null;
    });
  }

  const created = {
    id: 'user-1',
    email: 'pat.example@example.com',
    username: 'pat.example@example.com',
    firstName: 'Pat',
    lastName: 'Example',
    role: 'CLIENT',
  };
  const dto = { password: 'correct-horse', confirmPassword: 'correct-horse' };
  const RAW = '0123456789abcdef0123456789abcdef'; // 32-hex, like a real link token

  it('accepts the raw link token against a row storing the sha256 and clears it', async () => {
    const findUnique = contactLookup(sha256(RAW));
    const update = jest.fn(async () => ({}));
    const { auth } = makeAuth({
      contact: { findUnique, update },
      user: { create: jest.fn(async () => created) },
      membership: {
        upsert: jest.fn(async () => ({})),
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
    });

    const result = await auth.clientSignup(RAW, dto as never);
    expect(result.access_token).toBe('signed-session');

    // First lookup is by hash; the raw fallback must not fire for a hashed row.
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect((findUnique.mock.calls[0][0].where as Record<string, unknown>).invitationToken).toBe(
      sha256(RAW),
    );
    // Single use: the token column is cleared after accept.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invitationToken: null }),
      }),
    );
  });

  it('accepts a pre-deploy row holding the raw token once (transition fallback)', async () => {
    const findUnique = contactLookup(RAW);
    const update = jest.fn(async () => ({}));
    const { auth } = makeAuth({
      contact: { findUnique, update },
      user: { create: jest.fn(async () => created) },
      membership: {
        upsert: jest.fn(async () => ({})),
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
    });

    const result = await auth.clientSignup(RAW, dto as never);
    expect(result.access_token).toBe('signed-session');

    // Hash lookup first, then the raw fallback for the legacy row.
    expect(findUnique).toHaveBeenCalledTimes(2);
    expect((findUnique.mock.calls[0][0].where as Record<string, unknown>).invitationToken).toBe(
      sha256(RAW),
    );
    expect((findUnique.mock.calls[1][0].where as Record<string, unknown>).invitationToken).toBe(
      RAW,
    );
    // The legacy raw token is consumed and cleared exactly like a hashed one.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invitationToken: null }),
      }),
    );
  });

  it('refuses a token that matches neither the hash nor a raw legacy row', async () => {
    const findUnique = contactLookup(sha256(RAW));
    const userCreate = jest.fn();
    const { auth } = makeAuth({
      contact: { findUnique },
      user: { create: userCreate },
    });

    let caught: unknown;
    try {
      await auth.clientSignup('ffffffffffffffffffffffffffffffff', dto as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundException);
    expect((caught as NotFoundException).getResponse()).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('refuses when only a legacy raw row exists and the token differs', async () => {
    const findUnique = contactLookup('99999999999999999999999999999999');
    const userCreate = jest.fn();
    const { auth } = makeAuth({
      contact: { findUnique },
      user: { create: userCreate },
    });

    let caught: unknown;
    try {
      await auth.clientSignup(RAW, dto as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundException);
    expect((caught as NotFoundException).getResponse()).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(userCreate).not.toHaveBeenCalled();
  });

  // (f) A database read hands out the STORED 64-hex hash. Presenting that hash
  // as the token must be refused: the hash lookup misses (sha256(hash) is not
  // stored) and the raw fallback is gated on the legacy 32-hex shape, so a
  // 64-hex value never reaches `invitationToken: <presented>` again.
  it('refuses the stored 64-hex hash presented as the token (PO-KEY-1 r2)', async () => {
    const storedHash = sha256(RAW);
    const findUnique = contactLookup(storedHash);
    const userCreate = jest.fn();
    const { auth } = makeAuth({
      contact: { findUnique },
      user: { create: userCreate },
    });

    let caught: unknown;
    try {
      await auth.clientSignup(storedHash, dto as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundException);
    expect((caught as NotFoundException).getResponse()).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(userCreate).not.toHaveBeenCalled();
    // Only the hash lookup may run; the raw fallback must never fire for a
    // 64-hex presented value.
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect((findUnique.mock.calls[0][0].where as Record<string, unknown>).invitationToken).toBe(
      sha256(storedHash),
    );
  });

  // (h) A legacy invite minted before this deploy: the contact column holds
  // the raw token AND the provisional membership is invite:<raw>. Accepting
  // with the emailed raw token must sign up once, via the shape-gated
  // fallbacks, and deleteMany must consume the invite:<raw> row it matched.
  it('accepts a legacy invite (raw column + invite:<raw> membership) once and consumes the raw key', async () => {
    const findUnique = contactLookup(RAW);
    const membershipFindFirst = jest.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.userKey === `invite:${RAW}` ? { workspaceId: 'ws-1' } : null,
    );
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const prisma = {
      membership: { findFirst: membershipFindFirst },
      withWorkspace: jest.fn(
        async (
          _ws: string,
          _user: unknown,
          fn: (client: {
            contact: { findUnique: jest.Mock; update: jest.Mock };
            user: { create: jest.Mock };
            membership: { upsert: jest.Mock; deleteMany: jest.Mock };
          }) => unknown,
        ) =>
          fn({
            contact: { findUnique, update: jest.fn(async () => ({})) },
            user: { create: jest.fn(async () => created) },
            membership: { upsert: jest.fn(async () => ({})), deleteMany },
          }),
      ),
    };
    const jwt = { sign: jest.fn(() => 'signed-session') };
    const membershipService = fencedMembership(prisma);
    const auth = new AuthService(
      {} as never,
      jwt as never,
      { get: () => undefined } as never,
      prisma as never,
      {} as never,
      membershipService as never,
    );

    const result = await auth.clientSignup(RAW, dto as never);
    expect(result.access_token).toBe('signed-session');

    // Hash membership lookup first, raw membership fallback second (the row
    // the invite:<raw> key matched is what the workspace came from).
    expect(membershipFindFirst).toHaveBeenCalledTimes(2);
    expect((membershipFindFirst.mock.calls[0][0].where as Record<string, unknown>).userKey).toBe(
      `invite:${sha256(RAW)}`,
    );
    expect((membershipFindFirst.mock.calls[1][0].where as Record<string, unknown>).userKey).toBe(
      `invite:${RAW}`,
    );
    // Contact: hash lookup misses, the shape-gated raw fallback finds the row.
    expect(findUnique).toHaveBeenCalledTimes(2);
    // Single use: the SAME invite:<raw> key that matched is consumed.
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { userKey: `invite:${RAW}` } });
  });

  // (i) A post-deploy invite: the provisional membership is invite:<hash>.
  // Accepting with the emailed raw token resolves by the hash key and
  // deleteMany consumes invite:<hash> (never a raw key).
  it('a new invite consumes the invite:<hash> membership key', async () => {
    const findUnique = contactLookup(sha256(RAW));
    const membershipFindFirst = jest.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.userKey === `invite:${sha256(RAW)}` ? { workspaceId: 'ws-1' } : null,
    );
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const prisma = {
      membership: { findFirst: membershipFindFirst },
      withWorkspace: jest.fn(
        async (
          _ws: string,
          _user: unknown,
          fn: (client: {
            contact: { findUnique: jest.Mock; update: jest.Mock };
            user: { create: jest.Mock };
            membership: { upsert: jest.Mock; deleteMany: jest.Mock };
          }) => unknown,
        ) =>
          fn({
            contact: { findUnique, update: jest.fn(async () => ({})) },
            user: { create: jest.fn(async () => created) },
            membership: { upsert: jest.fn(async () => ({})), deleteMany },
          }),
      ),
    };
    const jwt = { sign: jest.fn(() => 'signed-session') };
    const membershipService = fencedMembership(prisma);
    const auth = new AuthService(
      {} as never,
      jwt as never,
      { get: () => undefined } as never,
      prisma as never,
      {} as never,
      membershipService as never,
    );

    const result = await auth.clientSignup(RAW, dto as never);
    expect(result.access_token).toBe('signed-session');

    // Hash membership key resolves on the first lookup; the legacy raw
    // fallback must not even run for a fresh invite.
    expect(membershipFindFirst).toHaveBeenCalledTimes(1);
    expect((membershipFindFirst.mock.calls[0][0].where as Record<string, unknown>).userKey).toBe(
      `invite:${sha256(RAW)}`,
    );
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { userKey: `invite:${sha256(RAW)}` } });
    expect(JSON.stringify(deleteMany.mock.calls)).not.toContain(`invite:${RAW}`);
  });
});

describe('ContactsService.update PO-KEY-1 audit details never carry the token', () => {
  it('drops invitationToken from the audited update details', async () => {
    const findUnique = jest.fn(async () => ({
      id: 'c1',
      workspaceId: 'ws1',
      organization: null,
      createdBy: { id: 'u1' },
      _count: { projects: 0 },
    }));
    const update = jest.fn(async (args: any) => ({ id: 'c1', ...args.data }));
    const auditLog = jest.fn();
    const svc = new ContactsService(
      {} as never,
      {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) =>
          fn({
            contact: { findUnique, findFirst: jest.fn(async () => null), update },
            organization: {},
          }),
        ),
        runInWorkspace: jest.fn(),
      } as never,
      { isConfigured: jest.fn(async () => false) } as never,
      { log: auditLog } as never,
    );

    await svc.update('ws1', { id: 'u1' } as never, 'c1', {
      invitationToken: 'raw-or-hashed-value',
    } as never);

    expect(auditLog).toHaveBeenCalledTimes(1);
    const details = (auditLog.mock.calls[0][0] as { details: Record<string, unknown> }).details;
    expect('invitationToken' in details).toBe(false);
    expect(JSON.stringify(details)).not.toContain('raw-or-hashed-value');
    // The DB write itself is unaffected: the update still carries the payload.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invitationToken: 'raw-or-hashed-value' }),
      }),
    );
  });
});

describe('AuthService.clientSignup refuses a locked workspace (PO-STATE-1)', () => {
  const dto = { password: 'correct-horse', confirmPassword: 'correct-horse' };
  const BOOTSTRAP = '0190a000-7e57-7000-8000-0000b007';

  // The REAL MembershipService is wired in so the lifecycle check exercised
  // here is the same one the global guard runs; only the prisma workspace
  // row is faked. `calls` records the order the workspace lock and the
  // writes happen in.
  function makeAuth(workspaceStatus: string, workspaceId = 'ws-locked-1') {
    const calls: string[] = [];
    const userCreate = jest.fn();
    const contactUpdate = jest.fn();
    const membershipUpsert = jest.fn();
    const membershipDeleteMany = jest.fn();
    const tx = {
      // The PO-231 lock statement (one ordered FOR UPDATE) answers from the
      // faked row; the real-lock proof is the SQL itself, asserted below, and
      // the PostgreSQL suite.
      $queryRaw: jest.fn(async () => []),
      workspace: {
        findUnique: jest.fn(async (_args?: unknown) => ({ status: workspaceStatus })),
      },
      contact: {
        findUnique: jest.fn(async () => ({
          id: 'contact-1',
          email: 'pat.example@example.com',
          firstName: 'Pat',
          lastName: 'Example',
          userId: null,
          invitationSentAt: new Date(),
        })),
        update: contactUpdate,
      },
      user: { create: userCreate },
      membership: { upsert: membershipUpsert, deleteMany: membershipDeleteMany },
    };
    withWorkspaceLockDouble(tx, async (ids) => {
      calls.push('workspace.lock');
      return Promise.all(
        ids.map(async (id) => ({ id, ...(await tx.workspace.findUnique({ where: { id } })) })),
      );
    });
    const prisma = {
      membership: {
        findFirst: jest.fn(async () => ({ workspaceId })),
        findMany: jest.fn(async () => []),
      },
      workspace: { findUnique: jest.fn(async (_args?: unknown) => ({ status: workspaceStatus })) },
      withWorkspace: jest.fn(
        async (_ws: string, _user: unknown, fn: (client: typeof tx) => unknown) => fn(tx),
      ),
      $queryRaw: jest.fn(async () => []),
      $transaction: jest.fn(async (fn: (client: unknown) => unknown): Promise<unknown> =>
        fn(prisma),
      ),
    };
    // The post-commit session fence locks the session workspace on the root
    // client; its row comes from `prisma.workspace.findUnique` (so a
    // `...Once` value there models a suspend that committed after signup).
    withWorkspaceLockDouble(prisma, async (ids) =>
      Promise.all(
        ids.map(async (id) => ({ id, ...(await prisma.workspace.findUnique({ where: { id } })) })),
      ),
    );
    const membershipService = new MembershipService(
      prisma as never,
      {
        get: (key: string, fallback?: string) =>
          key === 'DEFAULT_WORKSPACE_ID' ? BOOTSTRAP : fallback,
      } as never,
    );
    const jwt = { sign: jest.fn(() => 'signed-session') };
    const auth = new AuthService(
      {} as never,
      jwt as never,
      { get: () => undefined } as never,
      prisma as never,
      {} as never,
      membershipService as never,
    );
    return {
      auth,
      prisma,
      tx,
      jwt,
      calls,
      userCreate,
      contactUpdate,
      membershipUpsert,
      membershipDeleteMany,
    };
  }

  it.each([
    ['suspended', 'workspace_suspended'],
    ['archived', 'workspace_archived'],
    ['deleting', 'workspace_archived'],
  ])(
    'refuses a %s workspace whose lock committed before the check: %s, no writes (PO-STATE-1 R2-2)',
    async (status, code) => {
      const {
        auth,
        prisma,
        tx,
        jwt,
        userCreate,
        contactUpdate,
        membershipUpsert,
        membershipDeleteMany,
      } = makeAuth(status);

      let caught: unknown;
      try {
        await auth.clientSignup('tok-locked', dto as never);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ProblemDocumentException);
      const body = (caught as ProblemDocumentException).getResponse() as Record<string, unknown>;
      expect(body.status).toBe(403);
      expect(body.code).toBe(code);
      expect(body.workspace_status).toBe(status);
      // The check ran INSIDE the signup transaction, on the tx client, under
      // the ONE ordered FOR UPDATE lock statement, taken before any write.
      expect(prisma.withWorkspace).toHaveBeenCalled();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      const lockSql = String((tx.$queryRaw as jest.Mock).mock.calls[0][0]);
      expect(lockSql).toContain('ORDER BY id');
      expect(lockSql).toContain('FOR UPDATE');
      expect((tx.$queryRaw as jest.Mock).mock.calls[0][1]).toEqual(['ws-locked-1']);
      // Nothing was written: no user, no contact flip, no membership rows,
      // and no session was issued.
      expect(userCreate).not.toHaveBeenCalled();
      expect(contactUpdate).not.toHaveBeenCalled();
      expect(membershipUpsert).not.toHaveBeenCalled();
      expect(membershipDeleteMany).not.toHaveBeenCalled();
      expect(jwt.sign).not.toHaveBeenCalled();
    },
  );

  // PO-STATE-1 R2-2: the status check uses the transaction client and runs
  // BEFORE the first write (user.create), so a lock that commits first is
  // seen under the lock and nothing can slip in between check and write.
  it('takes the workspace row lock on the tx client before user.create', async () => {
    const created = {
      id: 'user-1',
      email: 'pat.example@example.com',
      username: 'pat.example@example.com',
      firstName: 'Pat',
      lastName: 'Example',
      role: 'CLIENT',
    };
    const { auth, calls, tx, userCreate, contactUpdate, membershipUpsert, membershipDeleteMany } =
      makeAuth('active');
    userCreate.mockImplementation(async () => {
      calls.push('user.create');
      return created;
    });
    contactUpdate.mockImplementation(async () => ({}));
    membershipUpsert.mockImplementation(async () => ({}));
    membershipDeleteMany.mockImplementation(async () => ({ count: 1 }));

    await auth.clientSignup('tok-open', dto as never);

    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(calls).toContain('workspace.lock');
    expect(calls).toContain('user.create');
    expect(calls.indexOf('workspace.lock')).toBeLessThan(calls.indexOf('user.create'));
  });

  // PO-STATE-1 R2-1: the bootstrap (DEFAULT_WORKSPACE_ID) workspace is not
  // exempt either: a locked row refuses the signup, writes nothing and
  // issues no JWT.
  it.each([
    ['suspended', 'workspace_suspended'],
    ['archived', 'workspace_archived'],
    ['deleting', 'workspace_archived'],
  ])(
    'refuses the BOOTSTRAP workspace when its row is %s (PO-STATE-1 R2-1)',
    async (status, code) => {
      const { auth, jwt, userCreate, contactUpdate, membershipUpsert, membershipDeleteMany } =
        makeAuth(status, BOOTSTRAP);

      let caught: unknown;
      try {
        await auth.clientSignup('tok-locked', dto as never);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ProblemDocumentException);
      const body = (caught as ProblemDocumentException).getResponse() as Record<string, unknown>;
      expect(body.status).toBe(403);
      expect(body.code).toBe(code);
      expect(body.workspace_status).toBe(status);
      expect(userCreate).not.toHaveBeenCalled();
      expect(contactUpdate).not.toHaveBeenCalled();
      expect(membershipUpsert).not.toHaveBeenCalled();
      expect(membershipDeleteMany).not.toHaveBeenCalled();
      expect(jwt.sign).not.toHaveBeenCalled();
    },
  );

  it('still signs up normally when the workspace is active', async () => {
    const created = {
      id: 'user-1',
      email: 'pat.example@example.com',
      username: 'pat.example@example.com',
      firstName: 'Pat',
      lastName: 'Example',
      role: 'CLIENT',
    };
    const { auth, userCreate, contactUpdate, membershipUpsert, membershipDeleteMany } =
      makeAuth('active');
    userCreate.mockImplementation(async () => created);
    contactUpdate.mockImplementation(async () => ({}));
    membershipUpsert.mockImplementation(async () => ({}));
    membershipDeleteMany.mockImplementation(async () => ({ count: 1 }));

    const result = await auth.clientSignup('tok-open', dto as never);

    expect(result.access_token).toBe('signed-session');
    expect(userCreate).toHaveBeenCalled();
    expect(contactUpdate).toHaveBeenCalled();
    expect(membershipUpsert).toHaveBeenCalled();
    expect(membershipDeleteMany).toHaveBeenCalled();
  });

  it('rechecks lifecycle after signup commits and before signing the session', async () => {
    const created = {
      id: 'user-1',
      email: 'pat.example@example.com',
      username: 'pat.example@example.com',
      firstName: 'Pat',
      lastName: 'Example',
      role: 'CLIENT',
    };
    const { auth, prisma, jwt, userCreate, contactUpdate, membershipUpsert, membershipDeleteMany } =
      makeAuth('active');
    userCreate.mockResolvedValue(created);
    contactUpdate.mockResolvedValue({});
    membershipUpsert.mockResolvedValue({});
    membershipDeleteMany.mockResolvedValue({ count: 1 });
    prisma.workspace.findUnique.mockResolvedValueOnce({ status: 'suspended' });

    await expect(auth.clientSignup('tok-raced', dto as never)).rejects.toBeInstanceOf(
      ProblemDocumentException,
    );
    expect(jwt.sign).not.toHaveBeenCalled();
  });
});

// Service fixtures here run as an authenticated web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
