import { AuditService } from '../../../src/audit/audit.service';
import { WorkspaceReadFixture, RUNS } from './workspace-read.harness';

const suite = RUNS ? describe : describe.skip;

suite('PO-RLSONLY-2C1 b: audit reads are scoped by workspace', () => {
  const fixture = new WorkspaceReadFixture();

  beforeAll(() => fixture.setup());
  afterAll(() => fixture.cleanup());

  it.each(['admin', 'app'] as const)('%s role sees only A lists and stats', async (role) => {
    const a = await fixture.admin.auditLog.create({
      data: {
        workspaceId: fixture.wsA,
        userId: fixture.user.id,
        projectId: fixture.projectA,
        action: 'CREATE',
        resource: 'Shared',
        resourceId: 'same',
      },
    });
    await fixture.admin.auditLog.create({
      data: {
        workspaceId: fixture.wsB,
        userId: fixture.user.id,
        projectId: fixture.projectB,
        action: 'DELETE',
        resource: 'Shared',
        resourceId: 'same',
      },
    });
    await fixture.admin.auditLog.create({
      data: {
        workspaceId: fixture.wsB,
        userId: fixture.user.id,
        projectId: fixture.projectB,
        action: 'UPDATE',
        resource: 'Other',
        resourceId: 'other',
      },
    });
    try {
      const prisma = fixture[role];
      const service = new AuditService(prisma, fixture.context(prisma));
      const all = await service.findAll(fixture.wsA, fixture.user);
      expect(all.logs.map((row) => row.id)).toEqual([a.id]);
      expect((all.logs[0] as typeof a & { project?: { id: string } }).project?.id).toBe(
        fixture.projectA,
      );
      expect(
        (await service.findByUser(fixture.wsA, fixture.user, fixture.user.id)).map((row) => row.id),
      ).toEqual([a.id]);
      expect(await service.findByProject(fixture.wsA, fixture.user, fixture.projectB)).toEqual([]);
      expect(
        (await service.findByResource(fixture.wsA, fixture.user, 'Shared', 'same')).map(
          (row) => row.id,
        ),
      ).toEqual([a.id]);
      const start = new Date(Date.now() - 86_400_000);
      const end = new Date(Date.now() + 86_400_000);
      expect(await service.getStatsByAction(fixture.wsA, fixture.user, start, end)).toEqual({
        CREATE: 1,
      });
      expect(await service.getStatsByResource(fixture.wsA, fixture.user, start, end)).toEqual({
        Shared: 1,
      });
    } finally {
      await fixture.admin.auditLog.deleteMany({
        where: { workspaceId: { in: [fixture.wsA, fixture.wsB] } },
      });
    }
  });

  it('does not expose a B project through an A audit row relation under the owner role', async () => {
    const row = await fixture.admin.auditLog.create({
      data: {
        workspaceId: fixture.wsA,
        userId: fixture.user.id,
        projectId: fixture.projectB,
        action: 'READ',
        resource: 'Project',
        resourceId: fixture.projectB,
      },
    });
    try {
      const service = new AuditService(fixture.admin, fixture.context(fixture.admin));
      const result = await service.findAll(fixture.wsA, fixture.user);
      expect(result.logs.map((log) => log.id)).not.toContain(row.id);
    } finally {
      await fixture.admin.auditLog.delete({ where: { id: row.id } });
    }
  });

  it.each(['admin', 'app'] as const)(
    '%s role rejects missing workspace before any query',
    async (role) => {
      const prisma = fixture[role];
      const service = new AuditService(prisma, fixture.context(prisma));
      const spy = jest.spyOn(prisma, 'withWorkspace');
      try {
        for (const workspaceId of [undefined, '']) {
          const ws = workspaceId as string;
          await expect(service.findAll(ws, fixture.user)).rejects.toThrow();
          await expect(service.findByUser(ws, fixture.user, fixture.user.id)).rejects.toThrow();
          await expect(service.findByProject(ws, fixture.user, fixture.projectA)).rejects.toThrow();
          await expect(
            service.findByResource(ws, fixture.user, 'Shared', 'same'),
          ).rejects.toThrow();
          await expect(service.getStatsByAction(ws, fixture.user)).rejects.toThrow();
          await expect(service.getStatsByResource(ws, fixture.user)).rejects.toThrow();
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );
});
