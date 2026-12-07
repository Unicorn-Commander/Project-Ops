import { BadRequestException, NotFoundException } from '@nestjs/common';
import { organizationFixture, OrganizationFixture, suite } from './organizations.harness';

suite('PO-RLSONLY-2B a: organization projects', () => {
  let fx: OrganizationFixture;
  beforeAll(async () => {
    fx = await organizationFixture();
  });
  afterAll(async () => {
    await fx?.close();
  });

  it.each([false, true])(
    'foreign and missing organizations both return 404 (children=%s)',
    async (children) => {
      await fx.project(fx.wsB, fx.orgB.id);
      for (const { service } of fx.services) {
        for (const id of [fx.orgB.id, 'missing-organization']) {
          await expect(service.getProjects(fx.wsA, fx.user, id, children)).rejects.toEqual(
            new NotFoundException(`Organization with ID ${id} not found`),
          );
        }
      }
    },
  );

  it('owner and app lists exclude foreign projects cross-linked to A and its children', async () => {
    const child = await fx.org(fx.wsA, fx.orgA.id);
    const own = await fx.project(fx.wsA, fx.orgA.id);
    const ownChild = await fx.project(fx.wsA, child.id);
    await fx.project(fx.wsB, fx.orgA.id);
    await fx.project(fx.wsB, child.id);
    for (const { service } of fx.services) {
      const ids = async (children: boolean) =>
        (await service.getProjects(fx.wsA, fx.user, fx.orgA.id, children))
          .map((row: { id: string }) => row.id)
          .sort();
      expect(await ids(false)).toEqual([own.id]);
      expect(await ids(true)).toEqual([own.id, ownChild.id].sort());
    }
  });

  it.each([undefined, '', '   '])(
    'rejects workspace %p before entering the database',
    async (workspaceId) => {
      for (const { service, context } of fx.services) {
        const query = jest.spyOn(context, 'runForUser');
        try {
          await expect(
            service.getProjects(workspaceId as string, fx.user, fx.orgA.id),
          ).rejects.toEqual(new BadRequestException('workspaceId is required'));
          expect(query).not.toHaveBeenCalled();
        } finally {
          query.mockRestore();
        }
      }
    },
  );
});
