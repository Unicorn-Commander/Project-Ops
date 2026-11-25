import { ContactsController } from '../../contacts/contacts.controller';
import { AuditController } from '../../audit/audit.controller';
import { UsersController } from '../../users/users.controller';

/** PO-DOS-1b: client-supplied take/limit is clamped at the controller edge. */
describe('list route caps (PO-DOS-1b)', () => {
  const user = { id: 'u1' } as any;

  it('GET /contacts clamps take=1000000 to 100', async () => {
    const svc = { findAll: jest.fn().mockResolvedValue([]) } as any;
    await new ContactsController(svc).findAll('ws-1', user, 0, 1000000);
    expect(svc.findAll.mock.calls[0][2].take).toBe(100);
  });

  it('GET /contacts/:id/projects clamps take=1000000 to 100', async () => {
    const svc = { findContactProjects: jest.fn().mockResolvedValue([]) } as any;
    await new ContactsController(svc).findContactProjects('ws-1', user, 'c1', 0, 1000000);
    expect(svc.findContactProjects.mock.calls[0][3].take).toBe(100);
  });

  it('GET /audit clamps limit=1000000 to 100 and reports the clamped limit', async () => {
    const svc = { findAll: jest.fn().mockResolvedValue({ logs: [], total: 0 }) } as any;
    const res = await new AuditController(svc).findAll('ws-1', user, 1, 1000000);
    expect(svc.findAll.mock.calls[0][2].take).toBe(100);
    expect(res.meta.limit).toBe(100);
  });

  it('GET /users clamps limit=1000000 to 1000 (frontend asks for 1000)', async () => {
    const usersService = {
      findAllInWorkspace: jest.fn().mockResolvedValue({ users: [], total: 0 }),
    } as any;
    const ctrl = new UsersController(usersService, {} as any, {} as any);
    await ctrl.findAll('ws-1', '1', '1000000');
    expect(usersService.findAllInWorkspace.mock.calls[0][1].take).toBe(1000);
  });

  it('negative / NaN offsets never reach Prisma (PO-DOS-1b)', async () => {
    const svc = { findAll: jest.fn().mockResolvedValue([]) } as any;
    await new ContactsController(svc).findAll('ws-1', user, -5, 10);
    expect(svc.findAll.mock.calls[0][2].skip).toBe(0);
    await new ContactsController(svc).findAll('ws-1', user, NaN, 10);
    expect(svc.findAll.mock.calls[1][2].skip).toBe(0);
    const psvc = { findContactProjects: jest.fn().mockResolvedValue([]) } as any;
    await new ContactsController(psvc).findContactProjects('ws-1', user, 'c1', -1, 10);
    expect(psvc.findContactProjects.mock.calls[0][3].skip).toBe(0);

    const usersService = {
      findAllInWorkspace: jest.fn().mockResolvedValue({ users: [], total: 0 }),
    } as any;
    const ctrl = new UsersController(usersService, {} as any, {} as any);
    for (const page of ['0', '-3', 'abc']) {
      await ctrl.findAll('ws-1', page, '10');
    }
    for (const call of usersService.findAllInWorkspace.mock.calls) {
      expect(call[1].skip).toBe(0);
    }
  });
});
