import { BadRequestException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { organizationFixture, OrganizationFixture, suite } from './organizations.harness';

suite('PO-RLSONLY-2B b: CLIENT contact resolution', () => {
  let fx: OrganizationFixture;
  beforeAll(async () => {
    fx = await organizationFixture();
  });
  afterAll(async () => {
    await fx?.close();
  });

  it('a foreign contact cannot grant access to A organizations; the local contact can', async () => {
    // userId is globally unique, while email is unique per workspace. Model
    // the same email in A/B, with the portal account linked to B first.
    const otherA = await fx.org(fx.wsA);
    const contactB = await fx.contact(fx.wsB, otherA.id, fx.user.id, fx.user.email);
    const contactA = await fx.contact(fx.wsA, fx.orgA.id, undefined, fx.user.email);
    const params = { userRole: UserRole.CLIENT, userId: fx.user.id };
    for (const { service } of fx.services) {
      expect(await service.findAll(fx.wsA, fx.user, params)).toEqual({
        organizations: [],
        total: 0,
      });
    }
    await fx.owner.contact.update({ where: { id: contactB.id }, data: { userId: null } });
    await fx.owner.contact.update({ where: { id: contactA.id }, data: { userId: fx.user.id } });
    for (const { service } of fx.services) {
      const result = await service.findAll(fx.wsA, fx.user, params);
      expect(result.organizations.map((row) => row.id)).toEqual([fx.orgA.id]);
      expect(result.total).toBe(1);
    }
  });

  it.each([undefined, '', '   '])(
    'workspace %p is rejected before contact resolution',
    async (workspaceId) => {
      for (const { service, context } of fx.services) {
        const query = jest.spyOn(context, 'runForUser');
        try {
          await expect(
            service.findAll(workspaceId as string, fx.user, {
              userRole: UserRole.CLIENT,
              userId: fx.user.id,
            }),
          ).rejects.toEqual(new BadRequestException('workspaceId is required'));
          expect(query).not.toHaveBeenCalled();
        } finally {
          query.mockRestore();
        }
      }
    },
  );
});
