import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, ProjectRole, UserRole, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { TasksService } from '../../../src/tasks/tasks.service';
import { ApprovalsService } from '../../../src/client-portal/approvals/approvals.service';
import { ClientPortalService } from '../../../src/client-portal/client-portal.service';
import { DocumentsService } from '../../../src/documents/documents.service';
import { TriageService } from '../../../src/triage/triage.service';
import { ProjectsService } from '../../../src/projects/projects.service';
import { ContactsService } from '../../../src/contacts/contacts.service';

export const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
export const appUrl = process.env.INVITATION_APP_DATABASE_URL;
export const dbSuite = adminUrl && appUrl ? describe : describe.skip;

export class TaskIsolationHarness {
  admin!: PrismaClient;
  app!: PrismaService;
  owner!: PrismaService;
  private originalUrl = process.env.DATABASE_URL;
  private workspaces: string[] = [];
  private users: string[] = [];
  private domain = '@po-rlsonly-2c2.example.com';

  async start() {
    this.admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await this.admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    this.app = new PrismaService();
    await this.app.$connect();
    process.env.DATABASE_URL = adminUrl!;
    this.owner = new PrismaService();
    await this.owner.$connect();
    const [appRole, ownerRole] = await Promise.all([
      this.app.$queryRaw<
        Array<{ rolbypassrls: boolean; rolsuper: boolean }>
      >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
      this.owner.$queryRaw<
        Array<{ rolbypassrls: boolean; rolsuper: boolean }>
      >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    ]);
    expect(appRole[0].rolbypassrls).toBe(false);
    expect(appRole[0].rolsuper).toBe(false);
    expect(ownerRole[0].rolbypassrls || ownerRole[0].rolsuper).toBe(true);
  }

  async stop() {
    if (this.workspaces.length) {
      const where = { workspaceId: { in: this.workspaces } };
      await this.admin.auditLog.deleteMany({ where });
      await this.admin.timeEntry.deleteMany({ where });
      await this.admin.approval.deleteMany({ where });
      await this.admin.document.deleteMany({ where });
      await this.admin.triageProposal.deleteMany({ where });
      await this.admin.taskDependency.deleteMany({ where });
      await this.admin.taskComment.deleteMany({ where });
      await this.admin.task.deleteMany({ where });
      await this.admin.project.deleteMany({ where });
      await this.admin.contact.deleteMany({ where });
      await this.admin.organization.deleteMany({ where });
      await this.admin.membership.deleteMany({ where });
      await this.admin.workspace.deleteMany({ where: { id: { in: this.workspaces } } });
    }
    if (this.users.length) {
      await this.admin.user.deleteMany({ where: { id: { in: this.users } } });
    }
    await this.app?.$disconnect();
    await this.owner?.$disconnect();
    await this.admin?.$disconnect();
    if (this.originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = this.originalUrl;
  }

  service(mode: 'app' | 'owner', workspaceId: string) {
    const prisma = mode === 'app' ? this.app : this.owner;
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: mode === 'app' ? 'true' : 'false',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      DEFAULT_WORKSPACE_ID: workspaceId,
    });
    const membership = new MembershipService(prisma, config);
    const context = new WorkspaceContextService(config, prisma, membership);
    const tasks = new TasksService(prisma, context, {} as any, config, { emit: jest.fn() } as any);
    const projects = new ProjectsService(
      prisma,
      {} as any,
      context,
      { emit: jest.fn() } as any,
      undefined,
      membership,
    );
    const contacts = new ContactsService(prisma, context, {} as any, {} as any);
    return {
      service: tasks,
      projects,
      contacts,
      approvals: new ApprovalsService(context, { log: jest.fn() } as any),
      clientPortal: new ClientPortalService(
        context,
        { log: jest.fn() } as any,
        { emit: jest.fn() } as any,
        {} as any,
      ),
      documents: new DocumentsService(prisma, {} as any, { log: jest.fn() } as any, context),
      triage: new TriageService(config, prisma, context, {} as any, tasks, undefined, membership),
      context,
    };
  }

  async fixture() {
    const makeWorkspace = async (name: string) => {
      const ws = await this.admin.workspace.create({
        data: { id: randomUUID(), slug: randomUUID(), displayName: name },
      });
      this.workspaces.push(ws.id);
      return ws.id;
    };
    const a = await makeWorkspace('Synthetic A');
    const b = await makeWorkspace('Synthetic B');
    const email = `admin-${randomUUID()}${this.domain}`;
    const user = await this.admin.user.create({
      data: {
        email,
        username: email,
        firstName: 'Synthetic',
        lastName: 'Admin',
        keycloakId: randomUUID(),
        role: UserRole.ADMIN,
      },
    });
    this.users.push(user.id);
    const guestUser = await this.admin.user.create({
      data: {
        email: `guest-${randomUUID()}${this.domain}`,
        username: `guest-${randomUUID()}${this.domain}`,
        firstName: 'Synthetic',
        lastName: 'Guest',
        keycloakId: randomUUID(),
        role: UserRole.STAFF,
      },
    });
    this.users.push(guestUser.id);
    await this.admin.membership.create({
      data: {
        userKey: user.keycloakId!,
        workspaceId: a,
        role: WorkspaceRole.ADMIN,
        status: 'ACTIVE',
      },
    });
    await this.admin.membership.create({
      data: {
        userKey: guestUser.keycloakId!,
        workspaceId: a,
        role: WorkspaceRole.GUEST,
        status: 'ACTIVE',
      },
    });
    const contactA = await this.admin.contact.create({
      data: {
        workspaceId: a,
        firstName: 'Synthetic',
        lastName: 'Contact',
        email: `contact-${randomUUID()}${this.domain}`,
        createdById: user.id,
        userId: user.id,
        portalAccessEnabled: true,
      },
    });
    const projectA = await this.admin.project.create({
      data: {
        workspaceId: a,
        projectNumber: randomUUID(),
        title: 'A',
        clientName: 'Synthetic',
        createdById: user.id,
        contactId: contactA.id,
      },
    });
    const projectB = await this.admin.project.create({
      data: {
        workspaceId: b,
        projectNumber: randomUUID(),
        title: 'B',
        clientName: 'Synthetic',
        createdById: user.id,
      },
    });
    await this.admin.projectMember.create({
      data: {
        projectId: projectA.id,
        userKey: guestUser.keycloakId!,
        workspaceId: a,
        role: ProjectRole.PROJECT_VIEWER,
        addedByKey: user.keycloakId!,
      },
    });
    const taskA = await this.admin.task.create({
      data: { workspaceId: a, projectId: projectA.id, title: 'A task', createdById: user.id },
    });
    const taskB = await this.admin.task.create({
      data: { workspaceId: b, projectId: projectB.id, title: 'B task', createdById: user.id },
    });
    return { a, b, user, guestUser, contactA, projectA, projectB, taskA, taskB };
  }
}
