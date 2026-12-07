import { BadRequestException, NotFoundException } from '@nestjs/common';
import { organizationFixture, OrganizationFixture, suite } from './organizations.harness';

suite('PO-RLSONLY-2B d: organization relation reads', () => {
  let fx: OrganizationFixture;
  beforeAll(async () => {
    fx = await organizationFixture();
  });
  afterAll(async () => {
    await fx?.close();
  });

  describe.each([0, 1])('r2-2 organization foreign keys under role %s', (role) => {
    it.each(['detail', 'list', 'hierarchy', 'descendant'] as const)(
      '%s nulls foreign references and preserves local references',
      async (path) => {
        const root = await fx.org(fx.wsA, fx.orgB.id);
        // A descendant's parent is necessarily local: the public hierarchy
        // first checks its root and the recursive join stays in the workspace.
        const target = path === 'descendant' ? await fx.org(fx.wsA, root.id) : root;
        const foreignContact = await fx.contact(fx.wsB, fx.orgB.id);
        await fx.owner.organization.update({
          where: { id: target.id },
          data: { primaryContactId: foreignContact.id },
        });
        const service = fx.services[role].service;
        const read = async () => {
          if (path === 'detail') return service.findOne(fx.wsA, fx.user, target.id);
          if (path === 'list') {
            const result = await service.findAll(fx.wsA, fx.user, { where: { id: target.id } });
            expect(result.total).toBe(1);
            return result.organizations[0];
          }
          const result = await service.getHierarchy(fx.wsA, fx.user, root.id);
          return path === 'descendant' ? result.hierarchy[0] : result;
        };
        let expectedParent: string | null = path === 'descendant' ? root.id : null;
        const foreign = await read();
        expect(foreign).toMatchObject({
          id: target.id,
          parentOrgId: expectedParent,
          primaryContactId: null,
          createdById: fx.user.id,
        });
        expect(JSON.stringify(foreign)).not.toContain(fx.orgB.id);
        expect(JSON.stringify(foreign)).not.toContain(foreignContact.id);

        const localContact = await fx.contact(fx.wsA, target.id);
        expectedParent = path === 'descendant' ? root.id : fx.orgA.id;
        await fx.owner.organization.update({
          where: { id: target.id },
          data: { parentOrgId: expectedParent, primaryContactId: localContact.id },
        });
        expect(await read()).toMatchObject({
          id: target.id,
          parentOrgId: expectedParent,
          primaryContactId: localContact.id,
          createdById: fx.user.id,
        });
      },
    );
  });

  async function corruptRelations() {
    const root = await fx.org(fx.wsA, fx.orgB.id);
    await fx.org(fx.wsB, root.id);
    const foreignContact = await fx.contact(fx.wsB, root.id);
    await fx.project(fx.wsB, root.id);
    await fx.owner.organization.update({
      where: { id: root.id },
      data: { primaryContactId: foreignContact.id },
    });
    return root;
  }

  it('detail filters foreign child/contact/parent/primary contact and all counts', async () => {
    const root = await corruptRelations();
    for (const { service } of fx.services) {
      const result = (await service.findOne(fx.wsA, fx.user, root.id)) as any;
      expect(result).toMatchObject({
        parentOrg: null,
        primaryContact: null,
        childOrgs: [],
        contacts: [],
        _count: { childOrgs: 0, contacts: 0, projects: 0 },
      });
    }
    const child = await fx.org(fx.wsA, root.id);
    const contact = await fx.contact(fx.wsA, root.id);
    await fx.project(fx.wsA, root.id);
    await fx.owner.organization.update({
      where: { id: root.id },
      data: {
        parentOrgId: fx.orgA.id,
        primaryContactId: contact.id,
      },
    });
    for (const { service } of fx.services) {
      const result = (await service.findOne(fx.wsA, fx.user, root.id)) as any;
      expect(result.childOrgs.map((row: { id: string }) => row.id)).toEqual([child.id]);
      expect(result.contacts.map((row: { id: string }) => row.id)).toEqual([contact.id]);
      expect(result.parentOrg.id).toBe(fx.orgA.id);
      expect(result.primaryContact.id).toBe(contact.id);
      expect(result._count).toEqual({ childOrgs: 1, contacts: 1, projects: 1 });
    }
  });

  it('list parent and counts have the same scope as detail', async () => {
    const root = await corruptRelations();
    for (const { service } of fx.services) {
      const { organizations } = await service.findAll(fx.wsA, fx.user, { where: { id: root.id } });
      expect(organizations).toHaveLength(1);
      expect(organizations[0]).toMatchObject({
        parentOrg: null,
        _count: { childOrgs: 0, contacts: 0, projects: 0 },
      });
    }
  });

  it('recursive hierarchy counts exclude foreign rows at every depth', async () => {
    const root = await fx.org(fx.wsA);
    const child = await fx.org(fx.wsA, root.id);
    const grandchild = await fx.org(fx.wsA, child.id);
    for (const organizationId of [child.id, grandchild.id]) {
      await fx.org(fx.wsB, organizationId);
      await fx.contact(fx.wsB, organizationId);
      await fx.project(fx.wsB, organizationId);
    }
    const ownContact = await fx.contact(fx.wsA, child.id);
    await fx.project(fx.wsA, child.id);
    for (const { service } of fx.services) {
      const result = await service.getHierarchy(fx.wsA, fx.user, root.id);
      expect(result.hierarchy).toHaveLength(1);
      expect(result.hierarchy[0]).toMatchObject({
        id: child.id,
        _count: { childOrgs: 1, contacts: 1, projects: 1 },
      });
      expect(result.hierarchy[0].children).toHaveLength(1);
      expect(result.hierarchy[0].children[0]).toMatchObject({
        id: grandchild.id,
        _count: { childOrgs: 0, contacts: 0, projects: 0 },
      });
      expect(
        (await service.getContacts(fx.wsA, fx.user, child.id)).map((row: { id: string }) => row.id),
      ).toEqual([ownContact.id]);
    }
  });

  it('contact endpoint filters foreign contacts and retains local safe fields', async () => {
    const root = await corruptRelations();
    for (const { service } of fx.services) {
      expect(await service.getContacts(fx.wsA, fx.user, root.id)).toEqual([]);
    }
    const own = await fx.contact(fx.wsA, root.id, fx.user.id);
    for (const { service } of fx.services) {
      const contacts = await service.getContacts(fx.wsA, fx.user, root.id);
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({ id: own.id, email: own.email, user: { id: fx.user.id } });
      expect(contacts[0]).not.toHaveProperty('invitationToken');
    }
  });

  it('project relation counts exclude foreign documents, comments and tasks', async () => {
    const root = await fx.org(fx.wsA);
    const project = await fx.project(fx.wsA, root.id);
    for (const workspaceId of [fx.wsA, fx.wsB]) {
      await fx.owner.document.create({
        data: {
          workspaceId,
          projectId: project.id,
          uploadedById: fx.user.id,
          fileName: 'example.txt',
          fileSize: 10,
          mimeType: 'text/plain',
          s3Key: `${workspaceId}/${project.id}`,
          s3Bucket: 'example',
        },
      });
      await fx.owner.comment.create({
        data: {
          workspaceId,
          projectId: project.id,
          authorId: fx.user.id,
          content: 'Example comment',
        },
      });
      await fx.owner.task.create({
        data: {
          workspaceId,
          projectId: project.id,
          createdById: fx.user.id,
          title: 'Example task',
        },
      });
    }
    for (const { service } of fx.services) {
      const projects = await service.getProjects(fx.wsA, fx.user, root.id);
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        organization: { id: root.id },
        _count: { documents: 1, comments: 1, tasks: 1 },
      });
    }
  });

  it.each(['findOne', 'getHierarchy', 'getContacts'] as const)(
    '%s gives identical 404s for foreign and missing ids',
    async (method) => {
      for (const { service } of fx.services) {
        for (const id of [fx.orgB.id, 'missing-organization']) {
          await expect(service[method](fx.wsA, fx.user, id)).rejects.toEqual(
            new NotFoundException(`Organization with ID ${id} not found`),
          );
        }
      }
    },
  );

  it.each([undefined, '', '   '])(
    'rejects workspace %p before any relation read',
    async (workspaceId) => {
      for (const { service, context, db } of fx.services) {
        const query = jest.spyOn(context, 'runForUser');
        try {
          for (const method of ['findOne', 'getHierarchy', 'getContacts'] as const) {
            await expect(
              service[method](workspaceId as string, fx.user, fx.orgA.id),
            ).rejects.toEqual(new BadRequestException('workspaceId is required'));
          }
          expect(query).not.toHaveBeenCalled();
        } finally {
          query.mockRestore();
        }
        await db.withWorkspace(fx.wsA, fx.user.id, async (tx) => {
          const raw = jest.spyOn(tx, '$queryRaw');
          const detail = jest.spyOn(tx.organization, 'findUnique');
          try {
            for (const helper of ['findOneInTx', 'getChildrenRecursive'] as const) {
              await expect(service[helper](tx, fx.orgA.id, workspaceId as string)).rejects.toEqual(
                new BadRequestException('workspaceId is required'),
              );
            }
            expect(raw).not.toHaveBeenCalled();
            expect(detail).not.toHaveBeenCalled();
          } finally {
            raw.mockRestore();
            detail.mockRestore();
          }
        });
      }
    },
  );
});
