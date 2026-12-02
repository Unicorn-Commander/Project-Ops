import { GoneException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthService } from '../auth/auth.service';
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

jest.mock('bcrypt', () => ({
  hash: jest.fn(async () => 'hashed-password'),
  compare: jest.fn(async () => true),
}));

const DAY = 24 * 60 * 60 * 1000;

function goneMessage(err: unknown): string {
  const body = (err as GoneException).getResponse();
  return typeof body === 'string' ? body : (body as { message: string }).message;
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
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const upsert = jest.fn(async () => ({}));
    const tx = {
      contact: {
        findUnique: jest.fn(async () => ({
          id: 'contact-1',
          firstName: 'Ada',
          lastName: 'Example',
          email: 'ada.example@example.com',
          userId: null,
          invitationToken: 'old-token',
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
    expect(written.invitationToken).toMatch(/^[0-9a-f]{32}$/);
    expect(written.invitationToken).not.toBe('old-token');
    expect(written.invitationSentAt.getTime()).toBeGreaterThanOrEqual(started);
    // PO-INVTOK-1: the API caller never receives the raw token, only the
    // copy-link URL (the invite UI needs the URL, not the bare credential).
    expect('invitationToken' in result).toBe(false);
    expect(result.invitationUrl).toBe(
      `https://portal.example/auth/client-signup#token=${written.invitationToken}`,
    );
    expect(result.invitationUrl).not.toContain('contact-signup');
    expect(result.emailSent).toBe(false);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { userKey: 'invite:old-token', workspaceId: 'ws-1' },
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userKey_workspaceId: {
            userKey: `invite:${written.invitationToken}`,
            workspaceId: 'ws-1',
          },
        },
      }),
    );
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
    expect(result.invitationUrl).toMatch(
      /^https:\/\/portal\.example\/auth\/client-signup#token=[0-9a-f]{32}$/,
    );
    // The URL embeds exactly the token written at rest, so the emailed link and
    // the sender's copy-link stay the same credential.
    expect(result.invitationUrl).toContain(
      (update.mock.calls[0][0].data as { invitationToken: string }).invitationToken,
    );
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
    const membershipService = { listActiveWorkspaces: jest.fn(async () => []) };
    const auth = new AuthService(
      {} as never,
      jwt as never,
      {} as never,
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
