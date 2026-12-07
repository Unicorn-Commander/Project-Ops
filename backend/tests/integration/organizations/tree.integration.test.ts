import { BadRequestException } from '@nestjs/common';
import { organizationFixture, OrganizationFixture, suite } from './organizations.harness';

suite('PO-RLSONLY-2B c: recursive organization boundaries', () => {
  let fx: OrganizationFixture;
  beforeAll(async () => {
    fx = await organizationFixture();
  });
  afterAll(async () => {
    await fx?.close();
  });

  it('descendant anchors and recursive steps cannot cross B or re-enter A', async () => {
    const childA = await fx.org(fx.wsA, fx.orgA.id);
    const anchorB = await fx.org(fx.wsB, fx.orgA.id);
    const recursiveB = await fx.org(fx.wsB, childA.id);
    const reentryA = await fx.org(fx.wsA, recursiveB.id);
    const anchorReentryA = await fx.org(fx.wsA, anchorB.id);
    const own = await fx.project(fx.wsA, childA.id);
    await fx.project(fx.wsA, reentryA.id);
    await fx.project(fx.wsA, anchorReentryA.id);
    for (const { service, db } of fx.services) {
      const ids = await db.withWorkspace(fx.wsA, fx.user.id, (tx) =>
        (service as any)['getDescendantIds'](tx, fx.orgA.id, fx.wsA),
      );
      expect(ids).toEqual([childA.id]);
      const projects = await service.getProjects(fx.wsA, fx.user, fx.orgA.id, true);
      expect(projects.map((row: { id: string }) => row.id)).toEqual([own.id]);
    }
  });

  it('ancestor anchors reject B and recursion stops at a foreign parent', async () => {
    const middleB = await fx.org(fx.wsB, fx.orgA.id);
    const leafA = await fx.org(fx.wsA, middleB.id);
    const localChildA = await fx.org(fx.wsA, leafA.id);
    await fx.contact(fx.wsA, leafA.id, fx.user.id);
    for (const { service, db } of fx.services) {
      const ancestors = (id: string) =>
        db.withWorkspace(fx.wsA, fx.user.id, (tx) =>
          (service as any)['getAncestorIds'](tx, id, fx.wsA),
        );
      expect(await ancestors(middleB.id)).toEqual([]);
      expect(await ancestors(localChildA.id)).toEqual([localChildA.id, leafA.id]);
      const list = await service.findAll(fx.wsA, fx.user, {
        userRole: 'CLIENT',
        userId: fx.user.id,
      });
      expect(list.organizations.map((row) => row.id).sort()).toEqual(
        [leafA.id, localChildA.id].sort(),
      );
    }
  });

  it.each([undefined, '', '   '])(
    'all tree helpers reject workspace %p before querying',
    async (workspaceId) => {
      for (const { service, db, context } of fx.services) {
        const contextQuery = jest.spyOn(context, 'runForUser');
        try {
          await expect(
            service.create(workspaceId as string, fx.user, {
              name: 'Example child',
              type: 'BUSINESS',
              parentOrgId: fx.orgA.id,
            }),
          ).rejects.toEqual(new BadRequestException('workspaceId is required'));
          await expect(
            service.update(workspaceId as string, fx.user, fx.orgA.id, {
              parentOrgId: fx.orgB.id,
            }),
          ).rejects.toEqual(new BadRequestException('workspaceId is required'));
          expect(contextQuery).not.toHaveBeenCalled();
        } finally {
          contextQuery.mockRestore();
        }
        await db.withWorkspace(fx.wsA, fx.user.id, async (tx) => {
          const query = jest.spyOn(tx, '$queryRaw');
          try {
            for (const helper of [
              'getDescendantIds',
              'getAncestorIds',
              'getOrganizationTreeIds',
            ] as const) {
              await expect(
                (service as any)[helper](tx, fx.orgA.id, workspaceId as string),
              ).rejects.toEqual(new BadRequestException('workspaceId is required'));
            }
            expect(query).not.toHaveBeenCalled();
          } finally {
            query.mockRestore();
          }
        });
      }
    },
  );
});
