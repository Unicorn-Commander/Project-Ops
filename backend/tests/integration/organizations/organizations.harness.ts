import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { OrganizationsService } from '../../../src/organizations/organizations.service';

export const suite =
  process.env.INVITATION_ADMIN_DATABASE_URL && process.env.INVITATION_APP_DATABASE_URL
    ? describe
    : describe.skip;

export async function organizationFixture() {
  const originalUrl = process.env.DATABASE_URL;
  const connect = async (url: string) => {
    process.env.DATABASE_URL = url;
    const prisma = new PrismaService();
    await prisma.$connect();
    return prisma;
  };
  let owner: PrismaService;
  let app: PrismaService;
  try {
    owner = await connect(process.env.INVITATION_ADMIN_DATABASE_URL!);
    app = await connect(process.env.INVITATION_APP_DATABASE_URL!);
  } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  }
  const role = (db: PrismaService) =>
    db.$queryRaw<
      Array<{
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>
    >`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
  expect((await role(owner))[0].rolbypassrls).toBe(true);
  expect((await role(app))[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  const tables = await owner.$queryRaw<Array<{ relrowsecurity: boolean }>>`
    SELECT relrowsecurity FROM pg_class
    WHERE relname IN ('organizations', 'contacts', 'projects')`;
  expect(tables).toHaveLength(3);
  expect(tables.every((table) => table.relrowsecurity)).toBe(true);

  const wsA = randomUUID();
  const wsB = randomUUID();
  for (const id of [wsA, wsB]) {
    await owner.workspace.create({ data: { id, slug: id, displayName: 'Example workspace' } });
  }
  const user = await owner.user.create({
    data: {
      email: `${randomUUID()}@example.com`,
      username: randomUUID(),
      firstName: 'Alex',
      lastName: 'Example',
      role: 'CLIENT',
      keycloakId: randomUUID(),
    },
  });
  await owner.membership.create({
    data: {
      workspaceId: wsA,
      userKey: user.keycloakId!,
      role: 'MEMBER',
      isDefault: true,
    },
  });
  const org = (workspaceId: string, parentOrgId?: string) =>
    owner.organization.create({
      data: {
        workspaceId,
        parentOrgId,
        name: 'Example organization',
        type: 'BUSINESS',
        createdById: user.id,
      },
    });
  const orgA = await org(wsA);
  const orgB = await org(wsB);
  const project = (workspaceId: string, organizationId: string) =>
    owner.project.create({
      data: {
        workspaceId,
        organizationId,
        projectNumber: randomUUID(),
        title: 'Example project',
        clientName: 'Example client',
        createdById: user.id,
      },
    });
  const contact = (
    workspaceId: string,
    organizationId: string,
    userId?: string,
    email = `${randomUUID()}@example.com`,
  ) =>
    owner.contact.create({
      data: {
        workspaceId,
        organizationId,
        userId,
        email,
        firstName: 'Sam',
        lastName: 'Example',
        createdById: user.id,
      },
    });
  const services = [owner, app].map((db) => {
    const config = new ConfigService({ PROJECT_OPS_TENANCY_ENABLED: 'true' });
    const context = new WorkspaceContextService(config, db, new MembershipService(db, config));
    return { db, context, service: new OrganizationsService(db, context) };
  });
  // Prove the role contrast with the same GUC before testing application predicates.
  expect(
    await owner.withWorkspace(wsA, user.id, (tx) =>
      tx.organization.count({
        where: { id: orgB.id },
      }),
    ),
  ).toBe(1);
  expect(
    await app.withWorkspace(wsA, user.id, (tx) =>
      tx.organization.count({
        where: { id: orgB.id },
      }),
    ),
  ).toBe(0);

  return {
    owner,
    wsA,
    wsB,
    user,
    orgA,
    orgB,
    org,
    project,
    contact,
    services,
    async close() {
      const where = { workspaceId: { in: [wsA, wsB] } };
      await owner.project.deleteMany({ where });
      await owner.contact.deleteMany({ where });
      await owner.organization.updateMany({ where, data: { parentOrgId: null } });
      await owner.organization.deleteMany({ where });
      await owner.workspace.deleteMany({ where: { id: { in: [wsA, wsB] } } });
      await owner.user.delete({ where: { id: user.id } });
      await Promise.all([owner.$disconnect(), app.$disconnect()]);
    },
  };
}
export type OrganizationFixture = Awaited<ReturnType<typeof organizationFixture>>;
