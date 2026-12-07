import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { PrismaService } from '../../../src/prisma/prisma.service';

export const RUNS = Boolean(
  process.env.PO_DISPOSABLE_DB === '1' &&
  process.env.INVITATION_ADMIN_DATABASE_URL &&
  process.env.INVITATION_APP_DATABASE_URL,
);

export class WorkspaceReadFixture {
  admin!: PrismaService;
  app!: PrismaService;
  user!: User;
  wsA = randomUUID();
  wsB = randomUUID();
  projectA!: string;
  projectB!: string;

  private async client(url: string): Promise<PrismaService> {
    const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = url;
      const client = new PrismaService();
      await client.$connect();
      return client;
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  }

  async setup(): Promise<void> {
    this.admin = await this.client(process.env.INVITATION_ADMIN_DATABASE_URL!);
    this.app = await this.client(process.env.INVITATION_APP_DATABASE_URL!);
    const owner = await this.admin.$queryRaw<{ rolbypassrls: boolean; rolsuper: boolean }[]>`
      SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    const runtime = await this.app.$queryRaw<{ rolbypassrls: boolean; rolsuper: boolean }[]>`
      SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(owner[0].rolbypassrls || owner[0].rolsuper).toBe(true);
    expect(runtime[0].rolbypassrls || runtime[0].rolsuper).toBe(false);

    for (const [id, suffix] of [
      [this.wsA, 'a'],
      [this.wsB, 'b'],
    ] as const) {
      await this.admin.workspace.create({
        data: { id, slug: `rlsonly-${suffix}-${id}`, displayName: `Fixture ${suffix}` },
      });
    }
    const address = `member-${randomUUID()}@example.com`;
    this.user = await this.admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Fixture',
        lastName: 'Member',
        keycloakId: randomUUID(),
        role: 'ADMIN',
      },
    });
    for (const workspaceId of [this.wsA, this.wsB]) {
      await this.admin.membership.create({
        data: {
          userKey: this.user.keycloakId!,
          workspaceId,
          role: 'OWNER',
          isDefault: workspaceId === this.wsA,
        },
      });
    }
    this.projectA = await this.project(this.wsA);
    this.projectB = await this.project(this.wsB);
  }

  private async project(workspaceId: string): Promise<string> {
    const row = await this.admin.project.create({
      data: {
        workspaceId,
        projectNumber: randomUUID(),
        title: 'Fixture project',
        clientName: 'Example client',
        createdById: this.user.id,
      },
    });
    return row.id;
  }

  context(prisma: PrismaService): WorkspaceContextService {
    const config = new ConfigService({ PROJECT_OPS_TENANCY_ENABLED: 'true' });
    return new WorkspaceContextService(config, prisma, new MembershipService(prisma, config));
  }

  async cleanup(): Promise<void> {
    if (this.admin && this.user) {
      const workspaceId = { in: [this.wsA, this.wsB] };
      await this.admin.notification.deleteMany({ where: { workspaceId } });
      await this.admin.auditLog.deleteMany({ where: { workspaceId } });
      await this.admin.project.deleteMany({ where: { workspaceId } });
      await this.admin.membership.deleteMany({ where: { workspaceId } });
      if (this.user) await this.admin.user.delete({ where: { id: this.user.id } });
      await this.admin.workspace.deleteMany({ where: { id: workspaceId } });
    }
    await this.app?.$disconnect();
    await this.admin?.$disconnect();
  }
}
