import { ConflictException } from '@nestjs/common';
import { CONTACT_READ_SCALAR_SELECT, ContactsService } from './contacts.service';

/**
 * Unit tests for ContactsService workspace-scoping and tenant-isolation
 * guarantees. The workspace chokepoint is mocked to invoke the callback with a
 * fake tx so we exercise the service's where-clause pinning without a DB.
 *
 * PO-B93-3: every workspace-scoped read pins workspaceId in the where clause.
 * PO-INVTOK-2: create() reads back with a select (not an include) so the live
 *   invitationToken column stays out of the API response.
 */
function makeService(tx: any) {
  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    runInWorkspace: jest.fn(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx)),
  };
  const emailService = { isConfigured: jest.fn(async () => false), sendInvitationEmail: jest.fn() };
  const auditService = { log: jest.fn() };
  const svc = new ContactsService({} as any, workspaceContext as any, emailService as any, auditService as any);
  return { svc, workspaceContext, emailService, auditService };
}

const user = { id: 'u1', email: 'a@x.co', role: 'ADMIN' } as any;
const WS = 'ws1';

describe('ContactsService.findAll — PO-B93-3 workspace pinning', () => {
  it('pins workspaceId in both the findMany and count where clauses', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const { svc } = makeService({ contact: { findMany, count } });

    await svc.findAll(WS, user, { skip: 0, take: 50 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: WS }),
      }),
    );
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({ workspaceId: WS }),
    });
  });

  it('combines the workspaceId pin with a search filter', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const { svc } = makeService({ contact: { findMany, count } });

    await svc.findAll(WS, user, { search: 'acme' });

    const where: any = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.workspaceId).toBe(WS);
    expect(where.OR).toHaveLength(4);
  });

  it('combines the workspaceId pin with an isActive filter', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const { svc } = makeService({ contact: { findMany, count } });

    await svc.findAll(WS, user, { isActive: true });

    expect((findMany.mock.calls[0] as any[])[0].where).toEqual({
      workspaceId: WS,
      isActive: true,
    });
    expect(count).toHaveBeenCalledWith({
      where: { workspaceId: WS, isActive: true },
    });
  });
});

describe('ContactsService.getContactStats — PO-B93-3 workspace pinning', () => {
  it('pins workspaceId in the top-contacts findMany where clause', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const { svc } = makeService({ contact: { findMany } });

    await svc.getContactStats(WS, user);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: WS, isActive: true },
      }),
    );
  });
});

describe('ContactsService.create — PO-INVTOK-2 create() uses a select read-back', () => {
  it('returns the contact without a raw invitationToken via a select read-back', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const created = {
      id: 'c1',
      workspaceId: WS,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@acme.com',
      organization: { id: 'o1', name: 'Acme', type: 'CUSTOMER' },
      createdBy: { id: 'u1', email: 'a@x.co', firstName: 'A', lastName: 'B', role: 'ADMIN' },
    };
    const create = jest.fn().mockImplementation(async (args: any) => created);
    const { svc } = makeService({ contact: { findFirst, create } });

    const res = await svc.create(WS, user, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@acme.com',
    });

    expect(create).toHaveBeenCalledTimes(1);
    const createArgs = (create.mock.calls[0] as any[])[0];
    // PO-INVTOK-2: the read-back uses a scalar select (no invitationToken),
    // not a full-row include.
    expect(createArgs.select).toBeDefined();
    expect('invitationToken' in createArgs.select).toBe(false);
    expect(createArgs.include).toBeUndefined();
    // The select includes the organization + createdBy relation the caller needs.
    expect(createArgs.select.organization).toBeDefined();
    expect(createArgs.select.createdBy).toBeDefined();
    // The response never carries a raw token.
    expect((res as any).invitationToken).toBeUndefined();
    expect(res.id).toBe('c1');
  });

  it('still writes the contact with workspaceId + createdById', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const create = jest.fn().mockImplementation(async (args: any) => ({
      id: 'c1',
      ...args.data,
      organization: { id: 'o1', name: 'Acme', type: 'CUSTOMER' },
      createdBy: { id: 'u1', email: 'a@x.co', firstName: 'A', lastName: 'B', role: 'ADMIN' },
    }));
    const { svc } = makeService({ contact: { findFirst, create } });

    await svc.create(WS, user, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@acme.com',
    });

    expect((create.mock.calls[0] as any[])[0].data).toEqual(
      expect.objectContaining({
        workspaceId: WS,
        createdById: 'u1',
        email: 'ada@acme.com',
      }),
    );
  });

  it('409s on a duplicate email within the workspace', async () => {
    const findFirst = jest.fn().mockResolvedValue({ id: 'existing' });
    const create = jest.fn();
    const { svc } = makeService({ contact: { findFirst, create } });

    await expect(
      svc.create(WS, user, { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@acme.com' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('ContactsService — PO-INVTOK-2 read shapes never expose invitationToken', () => {
  it('CONTACT_READ_SCALAR_SELECT excludes the live token column', () => {
    expect('invitationToken' in CONTACT_READ_SCALAR_SELECT).toBe(false);
    expect(CONTACT_READ_SCALAR_SELECT.id).toBe(true);
    expect(CONTACT_READ_SCALAR_SELECT.email).toBe(true);
  });
});
