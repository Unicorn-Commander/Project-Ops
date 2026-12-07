import { NotFoundException } from '@nestjs/common';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import { WorkspaceReadFixture, RUNS } from './workspace-read.harness';

const suite = RUNS ? describe : describe.skip;

suite('PO-RLSONLY-2C1 a: notifications are scoped by workspace', () => {
  const fixture = new WorkspaceReadFixture();

  beforeAll(() => fixture.setup());
  afterAll(() => fixture.cleanup());

  it.each(['admin', 'app'] as const)('%s role sees and updates only A rows', async (role) => {
    const notificationA = await fixture.admin.notification.create({
      data: { workspaceId: fixture.wsA, userId: fixture.user.id, type: 'MENTION', title: 'A' },
    });
    const notificationB = await fixture.admin.notification.create({
      data: { workspaceId: fixture.wsB, userId: fixture.user.id, type: 'MENTION', title: 'B' },
    });
    try {
      const prisma = fixture[role];
      const service = new NotificationsService(prisma, fixture.context(prisma), {} as any);
      const page = await service.findForUser(fixture.wsA, fixture.user, {});
      expect(page.notifications.map((row) => row.id)).toEqual([notificationA.id]);
      expect(page.total).toBe(1);
      expect(page.unreadCount).toBe(1);
      expect(await service.unreadCount(fixture.wsA, fixture.user)).toBe(1);
      await expect(
        service.markRead(fixture.wsA, fixture.user, notificationB.id),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(
        (await fixture.admin.notification.findUniqueOrThrow({ where: { id: notificationB.id } }))
          .readAt,
      ).toBeNull();
      expect(
        (await service.markRead(fixture.wsA, fixture.user, notificationA.id)).readAt,
      ).not.toBeNull();
    } finally {
      await fixture.admin.notification.deleteMany({
        where: { id: { in: [notificationA.id, notificationB.id] } },
      });
    }
  });

  it.each(['admin', 'app'] as const)(
    '%s role rejects missing workspace before any query',
    async (role) => {
      const prisma = fixture[role];
      const service = new NotificationsService(prisma, fixture.context(prisma), {} as any);
      const spy = jest.spyOn(prisma, 'withWorkspace');
      try {
        for (const workspaceId of [undefined, '']) {
          await expect(
            service.findForUser(workspaceId as string, fixture.user, {}),
          ).rejects.toThrow();
          await expect(service.unreadCount(workspaceId as string, fixture.user)).rejects.toThrow();
          await expect(
            service.markRead(workspaceId as string, fixture.user, 'missing'),
          ).rejects.toThrow();
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );
});
