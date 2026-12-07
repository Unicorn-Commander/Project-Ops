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

  it.each([0, 1])('r2-1 scopes project foreign keys under role %s', async (role) => {
    const root = await fx.org(fx.wsA);
    const foreignContact = await fx.contact(fx.wsB, fx.orgB.id);
    const localContact = await fx.contact(fx.wsA, root.id);
    const foreignParent = await fx.project(fx.wsB, fx.orgB.id);
    const localParent = await fx.project(fx.wsA, root.id);
    const corrupt = await fx.project(fx.wsA, root.id);
    const local = await fx.project(fx.wsA, root.id);
    for (const [project, contact, parent] of [
      [corrupt, foreignContact, foreignParent],
      [local, localContact, localParent],
    ]) {
      await fx.owner.project.update({
        where: { id: project.id },
        data: { contactId: contact.id, recurrenceParentId: parent.id },
      });
    }
    const rows = await fx.services[role].service.getProjects(fx.wsA, fx.user, root.id);
    expect(rows.find((row: { id: string }) => row.id === corrupt.id)).toMatchObject({
      contactId: null,
      recurrenceParentId: null,
      organizationId: root.id,
      createdById: fx.user.id,
    });
    expect(rows.find((row: { id: string }) => row.id === local.id)).toMatchObject({
      contactId: localContact.id,
      recurrenceParentId: localParent.id,
      organizationId: root.id,
      createdById: fx.user.id,
    });
    expect(JSON.stringify(rows)).not.toContain(foreignContact.id);
    expect(JSON.stringify(rows)).not.toContain(foreignParent.id);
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
