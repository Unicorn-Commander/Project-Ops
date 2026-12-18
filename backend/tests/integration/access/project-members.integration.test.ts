import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, ProjectRole, User, UserRole, WorkspaceRole } from '@prisma/client';
import request from 'supertest';
import { newDocumentKey } from '../../../src/documents/document-keys';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { buildProjectMembersApp, ProjectMembersHarness } from './project-members.harness';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;

/**
 * Invite a person or an agent to ONE project (task ed38db55), proven over real
 * HTTP guards, the real services and the MCP tool functions, against
 * PostgreSQL as the non-bypass application role.
 *
 * A workspace GUEST with a `project_members` row on project OWN sees OWN, its
 * tasks, documents and comments, and nothing else in the workspace. Everything
 * that hangs off the second project carries the marker OTHER, so "the guest
 * never receives OTHER" is one assertion on every response.
 *
 * The suite also pins what the existing roles get on the same paths (concrete
 * lists), so a change here that narrows or widens one of them fails.
 */
const OWN = 'AA-OWN';
const OTHER = 'ZZ-OTHER';
const FOREIGN = 'YY-FOREIGN';
const DOMAIN = '@project-members.example.com';
const PHONE = '555-0199';
const MONEY = '4242.42';

suite('project members: one project for a guest, real HTTP/PostgreSQL', () => {
  let h: ProjectMembersHarness;
  let app: INestApplication;
  let admin: PrismaClient;
  let prisma: PrismaService;
  let jwt: JwtService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const email = (name: string) => `${name}-${randomUUID()}${DOMAIN}`;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();

    h = await buildProjectMembersApp(prisma);
    app = h.app;
    jwt = h.jwt;

    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  afterAll(async () => {
    await app?.close();
    if (createdWorkspaceIds.length > 0) {
      const where = { workspaceId: { in: createdWorkspaceIds } };
      await admin.auditLog.deleteMany({ where });
      await admin.timeEntry.deleteMany({ where });
      await admin.triageProposal.deleteMany({ where });
      await admin.taskDependency.deleteMany({ where });
      await admin.taskComment.deleteMany({ where });
      await admin.comment.deleteMany({ where });
      await admin.document.deleteMany({ where });
      await admin.task.deleteMany({ where });
      await admin.projectMember.deleteMany({ where });
      await admin.project.deleteMany({ where });
      await admin.membership.deleteMany({ where });
      await admin.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    await admin?.user.deleteMany({
      where: { email: { endsWith: DOMAIN, mode: 'insensitive' } },
    });
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  // ── Fixture ─────────────────────────────────────────────────────────────

  async function makeWorkspace(label: string) {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: `Project members ${label}` },
    });
    createdWorkspaceIds.push(workspace.id);
    return workspace;
  }

  async function makeUser(
    workspaceId: string | null,
    name: string,
    role: UserRole,
    workspaceRole: WorkspaceRole | null,
  ) {
    const address = email(name);
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role,
      },
    });
    if (workspaceId && workspaceRole) {
      await admin.membership.create({
        data: {
          userKey: user.keycloakId!,
          workspaceId,
          role: workspaceRole,
          status: 'ACTIVE',
        },
      });
    }
    return user;
  }

  const addToProject = (
    workspaceId: string,
    projectId: string,
    user: User,
    role: ProjectRole,
    addedBy: User,
  ) =>
    admin.projectMember.create({
      data: {
        projectId,
        userKey: user.keycloakId!,
        workspaceId,
        role,
        addedByKey: addedBy.keycloakId!,
      },
    });

  async function fixture() {
    const workspace = await makeWorkspace('fixture');
    const ws = workspace.id;

    const owner = await makeUser(ws, 'owner', UserRole.ADMIN, WorkspaceRole.OWNER);
    const lead = await makeUser(ws, 'lead', UserRole.STAFF, WorkspaceRole.MANAGER);
    const member = await makeUser(ws, 'member', UserRole.STAFF, WorkspaceRole.MEMBER);
    const bystander = await makeUser(ws, 'bystander', UserRole.STAFF, WorkspaceRole.MEMBER);
    const viewer = await makeUser(ws, 'viewer', UserRole.STAFF, WorkspaceRole.VIEWER);
    const client = await makeUser(ws, 'client', UserRole.CLIENT, WorkspaceRole.VIEWER);
    // Guests. guestAdmin holds the highest global role there is.
    const guest = await makeUser(ws, 'guest', UserRole.STAFF, WorkspaceRole.GUEST);
    const guestViewer = await makeUser(ws, 'guest-viewer', UserRole.STAFF, WorkspaceRole.GUEST);
    const guestAdmin = await makeUser(ws, 'guest-admin', UserRole.ADMIN, WorkspaceRole.GUEST);
    const guestManager = await makeUser(ws, 'guest-manager', UserRole.STAFF, WorkspaceRole.GUEST);
    const guestNowhere = await makeUser(ws, 'guest-nowhere', UserRole.MANAGER, WorkspaceRole.GUEST);

    const makeProject = (title: string, extra: Record<string, unknown> = {}) =>
      admin.project.create({
        data: {
          workspaceId: ws,
          projectNumber: randomUUID(),
          title,
          clientName: 'Synthetic client',
          clientEmail: `client-contact${DOMAIN}`,
          clientPhone: PHONE,
          billingAmount: MONEY,
          createdById: owner.id,
          ...extra,
        },
      });
    const own = await makeProject(`${OWN} project`, { assignedToId: member.id });
    const other = await makeProject(`${OTHER} project`);

    await addToProject(ws, own.id, guest, ProjectRole.PROJECT_CONTRIBUTOR, owner);
    await addToProject(ws, own.id, guestViewer, ProjectRole.PROJECT_VIEWER, owner);
    await addToProject(ws, own.id, guestAdmin, ProjectRole.PROJECT_VIEWER, owner);
    await addToProject(ws, own.id, guestManager, ProjectRole.PROJECT_MANAGER, owner);
    // A plain member whose only link to the second project is a project row.
    await addToProject(ws, other.id, bystander, ProjectRole.PROJECT_VIEWER, owner);

    const makeTask = (projectId: string, title: string, extra: Record<string, unknown> = {}) =>
      admin.task.create({
        data: { workspaceId: ws, projectId, title, createdById: owner.id, ...extra },
      });
    const ownTask = await makeTask(own.id, `${OWN} task`, { assignedToId: member.id });
    const ownSubtask = await makeTask(own.id, `${OWN} subtask`, { parentTaskId: ownTask.id });
    const ownGuestTask = await makeTask(own.id, `${OWN} guest task`, { assignedToId: guest.id });
    // Assigned to the guest, but on a project the guest is not on.
    const otherTask = await makeTask(other.id, `${OTHER} task`, { assignedToId: guest.id });
    // The guest's task is blocked by a task on the other project.
    await admin.taskDependency.create({
      data: {
        workspaceId: ws,
        predecessorId: otherTask.id,
        successorId: ownTask.id,
        createdById: owner.id,
      },
    });

    const makeTaskComment = (taskId: string, content: string, authorId = owner.id) =>
      admin.taskComment.create({ data: { workspaceId: ws, taskId, authorId, content } });
    const ownTaskComment = await makeTaskComment(ownTask.id, `${OWN} task comment`);
    const otherTaskComment = await makeTaskComment(otherTask.id, `${OTHER} task comment`);

    const makeComment = (projectId: string, content: string) =>
      admin.comment.create({ data: { workspaceId: ws, projectId, authorId: owner.id, content } });
    const ownComment = await makeComment(own.id, `${OWN} project comment`);
    const otherComment = await makeComment(other.id, `${OTHER} project comment`);

    const makeDocument = (projectId: string | null, fileName: string) =>
      admin.document.create({
        data: {
          workspaceId: ws,
          projectId,
          uploadedById: owner.id,
          fileName,
          fileSize: 10,
          mimeType: 'text/plain',
          // The shape the server issues; storageKeyOwned refuses any other.
          s3Key: newDocumentKey(ws, fileName),
          s3Bucket: 'fixture',
          status: 'UPLOADED',
        },
      });
    const ownDocument = await makeDocument(own.id, `${OWN}-document.txt`);
    const otherDocument = await makeDocument(other.id, `${OTHER}-document.txt`);
    const orphanDocument = await makeDocument(null, `${OTHER}-orphan-document.txt`);

    for (const project of [own, other]) {
      await admin.timeEntry.create({
        data: {
          workspaceId: ws,
          userId: owner.id,
          projectId: project.id,
          description: `${project.id === own.id ? OWN : OTHER} time entry`,
          startedAt: new Date('2026-11-02T09:00:00Z'),
          endedAt: new Date('2026-11-02T10:00:00Z'),
          durationSeconds: 3600,
        },
      });
    }

    const makeProposal = (title: string, proposedProjectId: string | null, createdById: string) =>
      admin.triageProposal.create({
        data: {
          workspaceId: ws,
          sourceType: 'MANUAL',
          sourceActionItemId: randomUUID(),
          rawText: `raw text of ${title}`,
          proposedTitle: title,
          proposedProjectId,
          createdById,
        },
      });
    const onOwn = await makeProposal(`${OWN} proposal`, own.id, owner.id);
    const onOther = await makeProposal(`${OTHER} proposal`, other.id, owner.id);
    const unassigned = await makeProposal(`${OTHER} unassigned proposal`, null, owner.id);
    // Submitted by the guest, routed nowhere: a guest never sees the inbox.
    const guestUnassigned = await makeProposal(`${OTHER} guest unassigned`, null, guest.id);

    return {
      workspace,
      ws,
      owner,
      lead,
      member,
      bystander,
      viewer,
      client,
      guest,
      guestViewer,
      guestAdmin,
      guestManager,
      guestNowhere,
      own,
      other,
      ownTask,
      ownSubtask,
      ownGuestTask,
      otherTask,
      ownTaskComment,
      otherTaskComment,
      ownComment,
      otherComment,
      ownDocument,
      otherDocument,
      orphanDocument,
      onOwn,
      onOther,
      unassigned,
      guestUnassigned,
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  // ── HTTP helpers ────────────────────────────────────────────────────────

  const token = (user: User) =>
    jwt.sign(
      { sub: user.id, email: user.email, po_session: true },
      { secret: 'project-members-web-test-secret', expiresIn: '1h' },
    );
  const call = (
    user: User,
    workspaceId: string,
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    body?: unknown,
  ) => {
    const req = request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${token(user)}`)
      .set('X-Workspace-Id', workspaceId);
    return body === undefined ? req : req.send(body as object);
  };
  const get = (user: User, workspaceId: string, path: string) =>
    call(user, workspaceId, 'get', path);
  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
  const sorted = (...values: string[]) => [...values].sort();
  const text = (value: unknown) => JSON.stringify(value);

  /** Nothing of the other project, no address, no phone number, no money. */
  function expectGuestSafe(body: unknown) {
    const serialized = text(body);
    expect(serialized).not.toContain(OTHER);
    expect(serialized).not.toContain(FOREIGN);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain(PHONE);
    expect(serialized).not.toContain(MONEY);
  }

  // ── A guest reads their one project ─────────────────────────────────────

  describe('a GUEST reads project OWN and its children over REST', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });
    const guests = () => [f.guest, f.guestViewer, f.guestAdmin, f.guestManager];

    it('lists exactly their project', async () => {
      for (const user of guests()) {
        const res = await get(user, f.ws, '/projects');
        expect(res.status).toBe(200);
        expect(ids(res.body.data)).toEqual([f.own.id]);
        expect(res.body.meta.total).toBe(1);
        expectGuestSafe(res.body);
      }
    });

    it('opens their project with names but no address, phone number or money', async () => {
      for (const user of guests()) {
        const res = await get(user, f.ws, `/projects/${f.own.id}`);
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(f.own.id);
        expect(res.body.title).toBe(`${OWN} project`);
        // Decision C: the name of the person, never their address.
        expect(res.body.createdBy).toEqual({
          id: f.owner.id,
          firstName: 'Synthetic',
          lastName: 'owner',
        });
        expect(res.body.assignedTo.lastName).toBe('member');
        expect(res.body).not.toHaveProperty('clientEmail');
        expect(res.body).not.toHaveProperty('clientPhone');
        expect(res.body).not.toHaveProperty('billingAmount');
        expectGuestSafe(res.body);
      }
    });

    it('gets 404 for the other project and never its row', async () => {
      for (const user of [...guests(), f.guestNowhere]) {
        const res = await get(user, f.ws, `/projects/${f.other.id}`);
        expect(res.status).toBe(404);
        expectGuestSafe(res.body);
      }
    });

    it('a guest with no project row sees an empty workspace', async () => {
      const list = await get(f.guestNowhere, f.ws, '/projects');
      expect(list.status).toBe(200);
      expect(list.body.data).toEqual([]);
      expect((await get(f.guestNowhere, f.ws, `/projects/${f.own.id}`)).status).toBe(404);
      const tasks = await get(f.guestNowhere, f.ws, '/tasks');
      expect(tasks.body.data).toEqual([]);
      expect((await get(f.guestNowhere, f.ws, '/documents')).body.data).toEqual([]);
    });

    it('lists only the tasks of their project', async () => {
      for (const user of guests()) {
        const all = await get(user, f.ws, '/tasks');
        expect(all.status).toBe(200);
        expect(ids(all.body.data)).toEqual(
          sorted(f.ownTask.id, f.ownSubtask.id, f.ownGuestTask.id),
        );
        expect(all.body.total).toBe(3);
        expectGuestSafe(all.body);

        // Asking for the other project by filter returns nothing, not its tasks.
        const filtered = await get(user, f.ws, `/tasks?projectId=${f.other.id}`);
        expect(filtered.status).toBe(200);
        expect(filtered.body.data).toEqual([]);
        expect(filtered.body.total).toBe(0);

        const byProject = await get(user, f.ws, `/tasks/project/${f.own.id}`);
        expect(byProject.status).toBe(200);
        expect(ids(byProject.body)).toEqual(
          sorted(f.ownTask.id, f.ownSubtask.id, f.ownGuestTask.id),
        );
        expectGuestSafe(byProject.body);
        expect((await get(user, f.ws, `/tasks/project/${f.other.id}`)).status).toBe(404);
      }
    });

    it('"my tasks" leaves out an assignment on a project the guest is not on', async () => {
      const mine = await get(f.guest, f.ws, '/tasks/my-tasks');
      expect(mine.status).toBe(200);
      expect(ids(mine.body)).toEqual([f.ownGuestTask.id]);
      expectGuestSafe(mine.body);
    });

    it('opens a task of their project; a blocker on another project stays hidden', async () => {
      for (const user of guests()) {
        const res = await get(user, f.ws, `/tasks/${f.ownTask.id}`);
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(f.ownTask.id);
        expect(res.body.isBlocked).toBe(true);
        expect(res.body.openBlockers).toEqual([]);
        expect(res.body.createdBy.lastName).toBe('owner');
        expectGuestSafe(res.body);

        const otherTask = await get(user, f.ws, `/tasks/${f.otherTask.id}`);
        expect(otherTask.status).toBe(404);
        expectGuestSafe(otherTask.body);
      }
    });

    it('reads the comments and subtasks of their tasks only', async () => {
      for (const user of guests()) {
        const comments = await get(user, f.ws, `/tasks/${f.ownTask.id}/comments`);
        expect(comments.status).toBe(200);
        expect(ids(comments.body)).toEqual([f.ownTaskComment.id]);
        expect(comments.body[0].author.lastName).toBe('owner');
        expectGuestSafe(comments.body);
        expect((await get(user, f.ws, `/tasks/${f.otherTask.id}/comments`)).status).toBe(404);

        const subtasks = await get(user, f.ws, `/tasks/${f.ownTask.id}/subtasks`);
        expect(subtasks.status).toBe(200);
        expect(text(subtasks.body)).toContain(f.ownSubtask.id);
        expectGuestSafe(subtasks.body);
        expect((await get(user, f.ws, `/tasks/${f.otherTask.id}/subtasks`)).status).toBe(404);
      }
    });

    it('reads the documents of their project only, never an unattached one', async () => {
      for (const user of guests()) {
        const all = await get(user, f.ws, '/documents');
        expect(all.status).toBe(200);
        expect(ids(all.body.data)).toEqual([f.ownDocument.id]);
        expectGuestSafe(all.body);

        const byProject = await get(user, f.ws, `/documents/project/${f.own.id}`);
        expect(byProject.status).toBe(200);
        expect(ids(byProject.body)).toEqual([f.ownDocument.id]);
        expect((await get(user, f.ws, `/documents/project/${f.other.id}`)).status).toBe(404);

        const one = await get(user, f.ws, `/documents/${f.ownDocument.id}`);
        expect(one.status).toBe(200);
        expect(one.body.fileName).toBe(`${OWN}-document.txt`);
        expectGuestSafe(one.body);

        const url = await get(user, f.ws, `/documents/${f.ownDocument.id}/download-url`);
        expect(url.status).toBe(410);
        expect(url.body).toEqual({ error: 'gone', detail: 'use GET /documents/:id/download' });
        expectGuestSafe(url.body);

        for (const hidden of [f.otherDocument, f.orphanDocument]) {
          for (const suffix of ['', '/download-url', '/download', '/view']) {
            const res = await get(user, f.ws, `/documents/${hidden.id}${suffix}`);
            expect(res.status).toBe(404);
            expectGuestSafe(res.body);
          }
        }
      }
    });

    it('reads the project comments of their project only', async () => {
      for (const user of guests()) {
        const byProject = await get(user, f.ws, `/comments/project/${f.own.id}`);
        expect(byProject.status).toBe(200);
        expect(ids(byProject.body)).toEqual([f.ownComment.id]);
        expect(byProject.body[0].user).toEqual({ id: f.owner.id, name: 'Synthetic owner' });
        expectGuestSafe(byProject.body);
        expect((await get(user, f.ws, `/comments/project/${f.other.id}`)).status).toBe(404);

        const all = await get(user, f.ws, '/comments');
        expect(all.status).toBe(200);
        expect(text(all.body)).toContain(f.ownComment.id);
        expectGuestSafe(all.body);

        expect((await get(user, f.ws, `/comments/${f.ownComment.id}`)).status).toBe(200);
        expect((await get(user, f.ws, `/comments/${f.otherComment.id}`)).status).toBe(404);
      }
    });

    it('sees who is on their project by name and project role only', async () => {
      for (const user of guests()) {
        const res = await get(user, f.ws, `/projects/${f.own.id}/members`);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(4);
        expect(res.body).toContainEqual({
          id: f.guestManager.id,
          firstName: 'Synthetic',
          lastName: 'guest-manager',
          role: ProjectRole.PROJECT_MANAGER,
        });
        for (const row of res.body) {
          expect(Object.keys(row).sort()).toEqual(['firstName', 'id', 'lastName', 'role']);
        }
        expectGuestSafe(res.body);
        expect((await get(user, f.ws, `/projects/${f.other.id}/members`)).status).toBe(404);
      }
    });

    it('is never shown triage proposals by the service, even ones they submitted', async () => {
      // The routes refuse a guest (see the deny list); this is the rule itself.
      const proposals = await h.triage.listProposals(f.ws, f.guest);
      expect(ids(proposals as Array<{ id: string }>)).toEqual([f.onOwn.id]);
      expect(await h.triage.listInbox(f.ws, f.guest)).toEqual([]);
      expect(await h.triage.listProposals(f.ws, f.guestNowhere)).toEqual([]);
    });
  });

  // ── The same guest through the MCP tool functions ───────────────────────

  describe('a GUEST through the MCP tool functions', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });
    const guests = () => [f.guest, f.guestViewer, f.guestAdmin, f.guestManager];
    const notOther = (value: unknown) => expect(text(value)).not.toContain(OTHER);

    it('lists, opens and searches only their project', async () => {
      for (const user of guests()) {
        const tools = h.toolsFor(f.ws);
        const list = await tools.listMyProjects(user, {});
        expect(ids(list.projects)).toEqual([f.own.id]);
        notOther(list);

        const project: any = await tools.getProject(user, { id: f.own.id });
        expect(project.id).toBe(f.own.id);
        notOther(project);
        await expect(tools.getProject(user, { id: f.other.id })).rejects.toThrow();
        await expect(
          tools.getProject(user, { projectNumber: f.other.projectNumber }),
        ).rejects.toThrow();

        const search = await tools.searchProjects(user, { query: 'project' });
        expect(ids(search.projects as Array<{ id: string }>)).toEqual([f.own.id]);
        expect((await tools.searchProjects(user, { query: OTHER })).projects).toEqual([]);
      }
    });

    it('reads tasks, comments and documents of their project only', async () => {
      for (const user of guests()) {
        const tools = h.toolsFor(f.ws);
        const tasks: any = await tools.listProjectTasks(user, { projectId: f.own.id });
        expect(ids(tasks.tasks)).toEqual(sorted(f.ownTask.id, f.ownSubtask.id, f.ownGuestTask.id));
        notOther(tasks);
        await expect(tools.listProjectTasks(user, { projectId: f.other.id })).rejects.toThrow();

        const task: any = await tools.getTask(user, { taskId: f.ownTask.id });
        expect(task.id).toBe(f.ownTask.id);
        // The edge to the other project's task is not shown.
        expect(task.dependencies.dependsOn).toEqual([]);
        expect(task.openBlockers).toEqual([]);
        notOther(task);
        await expect(tools.getTask(user, { taskId: f.otherTask.id })).rejects.toThrow();

        const comments: any = await tools.listTaskComments(user, { taskId: f.ownTask.id });
        notOther(comments);
        expect(text(comments)).toContain(f.ownTaskComment.id);
        await expect(tools.listTaskComments(user, { taskId: f.otherTask.id })).rejects.toThrow();

        const subtasks: any = await tools.listTaskSubtasks(user, { taskId: f.ownTask.id });
        expect(text(subtasks)).toContain(f.ownSubtask.id);
        await expect(tools.listTaskSubtasks(user, { taskId: f.otherTask.id })).rejects.toThrow();

        const documents: any = await tools.listProjectDocuments(user, { projectId: f.own.id });
        expect(ids(documents.documents)).toEqual([f.ownDocument.id]);
        await expect(tools.listProjectDocuments(user, { projectId: f.other.id })).rejects.toThrow();
        for (const hidden of [f.otherDocument, f.orphanDocument]) {
          await expect(tools.getDocumentContent(user, { documentId: hidden.id })).rejects.toThrow();
        }
      }
    });

    it('"my tasks" leaves out an assignment on a project the guest is not on', async () => {
      const mine: any = await h.toolsFor(f.ws).listMyTasks(f.guest, {});
      expect(ids(mine.tasks)).toEqual([f.ownGuestTask.id]);
      notOther(mine);
    });

    it('a guest with no project row gets nothing', async () => {
      const tools = h.toolsFor(f.ws);
      expect((await tools.listMyProjects(f.guestNowhere, {})).projects).toEqual([]);
      await expect(tools.getProject(f.guestNowhere, { id: f.own.id })).rejects.toThrow();
      await expect(tools.getTask(f.guestNowhere, { taskId: f.ownTask.id })).rejects.toThrow();
    });
  });

  // ── What a guest is denied outright ─────────────────────────────────────

  describe('a GUEST is refused everything outside their projects', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });

    const denied = (): Array<['get' | 'post' | 'patch' | 'delete', string, unknown?]> => [
      // Member roster and invitations.
      ['get', `/workspaces/${f.ws}/members`],
      ['post', `/workspaces/${f.ws}/members`, { email: `new${DOMAIN}`, role: 'MEMBER' }],
      ['get', `/workspaces/${f.ws}/invitations`],
      // Workspace settings: roles, pause, removal.
      ['patch', `/workspaces/${f.ws}/members/${f.member.keycloakId}`, { role: 'MANAGER' }],
      ['post', `/workspaces/${f.ws}/members/${f.member.keycloakId}/pause`, {}],
      ['delete', `/workspaces/${f.ws}/members/${f.member.keycloakId}`],
      // Audit log.
      ['get', '/audit'],
      ['get', `/audit/project/${f.own.id}`],
      // Reports, capacity and utilization.
      ['get', '/reporting/portfolio'],
      ['get', '/reporting/profitability'],
      ['get', '/reporting/throughput'],
      ['get', '/capacity'],
      ['get', '/capacity/me'],
      ['get', '/time-reports/utilization'],
      ['get', '/time-reports/wip'],
      ['get', '/dashboard/overview'],
      ['get', '/dashboard/recent-activity'],
      // Organizations and contacts.
      ['get', '/organizations'],
      ['get', '/contacts'],
      // Billing and time.
      ['post', '/billing/drafts', {}],
      ['get', '/billing-rates'],
      ['get', '/time-entries'],
      ['get', `/projects/${f.own.id}/budget`],
      // Automations and custom-field admin.
      ['get', '/automations'],
      ['get', '/custom-fields?entity=TASK'],
      ['post', '/custom-fields', { name: 'x', entity: 'TASK', type: 'TEXT' }],
      // Project create, clone, change, delete, stats.
      ['post', '/projects', { title: 'Guest project', clientName: 'Synthetic' }],
      ['post', `/projects/${f.own.id}/clone`, {}],
      ['patch', `/projects/${f.own.id}`, { title: 'Renamed by a guest' }],
      ['patch', `/projects/${f.own.id}/status`, { status: 'COMPLETED' }],
      ['delete', `/projects/${f.own.id}`],
      ['get', '/projects/stats/status'],
      ['get', '/projects/stats/priority'],
      // Triage, including the unassigned inbox.
      ['get', '/triage/inbox'],
      ['get', '/triage/proposals'],
      ['post', '/triage/create-project', {}],
      // Task operations outside the contributor role.
      ['delete', `/tasks/${f.ownTask.id}`],
      ['patch', `/tasks/${f.ownTask.id}/assign`, { assignedToId: f.guest.id }],
      ['get', `/tasks/${f.ownTask.id}/dependencies`],
      ['post', `/tasks/${f.ownTask.id}/dependencies`, { taskId: f.ownSubtask.id }],
      ['get', '/tasks/overdue'],
      ['get', `/tasks/user/${f.member.id}`],
      // Document and project-comment writes.
      ['post', '/documents', { fileName: 'x.txt', projectId: f.own.id }],
      ['patch', `/documents/${f.ownDocument.id}`, { description: 'x' }],
      ['delete', `/documents/${f.ownDocument.id}`],
      ['delete', `/comments/${f.ownComment.id}`],
    ];

    it('answers 403 on every one of them, for a guest of any global role and project role', async () => {
      for (const user of [f.guest, f.guestAdmin, f.guestManager, f.guestNowhere]) {
        for (const [method, path, body] of denied()) {
          const res = await call(user, f.ws, method, path, body);
          expect([path, res.status]).toEqual([path, 403]);
          expectGuestSafe(res.body);
        }
      }
    });

    it('changed nothing while being refused', async () => {
      expect(await admin.project.count({ where: { workspaceId: f.ws } })).toBe(2);
      expect((await admin.project.findUnique({ where: { id: f.own.id } }))!.title).toBe(
        `${OWN} project`,
      );
      expect(await admin.task.count({ where: { workspaceId: f.ws } })).toBe(4);
      expect(await admin.document.count({ where: { workspaceId: f.ws } })).toBe(3);
      expect(await admin.comment.count({ where: { workspaceId: f.ws } })).toBe(2);
      expect(
        (await admin.membership.findUnique({
          where: { userKey_workspaceId: { userKey: f.member.keycloakId!, workspaceId: f.ws } },
        }))!.role,
      ).toBe(WorkspaceRole.MEMBER);
    });

    it('the same roster and stats routes still answer a member', async () => {
      const roster = await get(f.member, f.ws, `/workspaces/${f.ws}/members`);
      expect(roster.status).toBe(200);
      expect(text(roster.body)).toContain(f.owner.email);
      expect((await get(f.member, f.ws, '/projects/stats/status')).status).toBe(200);
    });
  });

  // ── Project roles: writes ───────────────────────────────────────────────

  describe('project roles decide what a GUEST may write', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });

    it('a contributor adds a task and a comment on their project', async () => {
      const task = await call(f.guest, f.ws, 'post', '/tasks', {
        projectId: f.own.id,
        title: `${OWN} task added by the guest`,
      });
      expect(task.status).toBe(201);
      expect(task.body.projectId).toBe(f.own.id);
      expectGuestSafe(task.body);
      const stored = await admin.task.findUnique({ where: { id: task.body.id } });
      expect(stored).toMatchObject({ projectId: f.own.id, createdById: f.guest.id });

      const comment = await call(f.guest, f.ws, 'post', `/tasks/${f.ownTask.id}/comments`, {
        content: `${OWN} comment by the guest`,
      });
      expect(comment.status).toBe(201);
      expectGuestSafe(comment.body);
      expect(
        await admin.taskComment.count({ where: { taskId: f.ownTask.id, authorId: f.guest.id } }),
      ).toBe(1);

      const projectComment = await call(f.guest, f.ws, 'post', '/comments', {
        projectId: f.own.id,
        content: `${OWN} project comment by the guest`,
      });
      expect(projectComment.status).toBe(201);
      expectGuestSafe(projectComment.body);
    });

    it('a contributor edits any task of their project, within limits', async () => {
      // Created by the owner and assigned to someone else: still theirs to edit.
      const renamed = await call(f.guest, f.ws, 'patch', `/tasks/${f.ownSubtask.id}`, {
        title: `${OWN} subtask renamed`,
      });
      expect(renamed.status).toBe(200);
      expect(renamed.body.title).toBe(`${OWN} subtask renamed`);
      expectGuestSafe(renamed.body);

      const status = await call(f.guest, f.ws, 'patch', `/tasks/${f.ownSubtask.id}/status`, {
        status: 'IN_PROGRESS',
      });
      expect(status.status).toBe(200);

      // Someone on the project may be assigned; someone who is not may not.
      const assignOn = await call(f.guest, f.ws, 'patch', `/tasks/${f.ownSubtask.id}`, {
        assignedToId: f.guestViewer.id,
      });
      expect(assignOn.status).toBe(200);
      const assignOff = await call(f.guest, f.ws, 'patch', `/tasks/${f.ownSubtask.id}`, {
        assignedToId: f.bystander.id,
      });
      expect(assignOff.status).toBe(403);

      for (const body of [
        { projectId: f.other.id },
        { fixedAmount: 100 },
        { recurrenceRule: 'FREQ=WEEKLY;INTERVAL=1' },
        { status: 'COMPLETED', force: true },
      ]) {
        const res = await call(f.guest, f.ws, 'patch', `/tasks/${f.ownSubtask.id}`, body);
        expect([body, res.status]).toEqual([body, 403]);
      }
      const after = await admin.task.findUnique({ where: { id: f.ownSubtask.id } });
      expect(after).toMatchObject({
        projectId: f.own.id,
        fixedAmount: null,
        recurrenceRule: null,
        assignedToId: f.guestViewer.id,
        status: 'IN_PROGRESS',
      });
    });

    it('completing a blocked task is refused without naming the blocker', async () => {
      const res = await call(f.guest, f.ws, 'post', `/tasks/${f.ownTask.id}/complete`, {});
      expect(res.status).toBe(409);
      expectGuestSafe(res.body);
      expect(text(res.body)).not.toContain(f.otherTask.id);
    });

    it('a contributor cannot write on the other project: it does not exist for them', async () => {
      const attempts: Array<['post' | 'patch', string, unknown]> = [
        ['post', '/tasks', { projectId: f.other.id, title: 'Should not exist' }],
        ['post', `/tasks/${f.otherTask.id}/comments`, { content: 'Should not exist' }],
        ['patch', `/tasks/${f.otherTask.id}`, { title: 'Should not change' }],
        ['patch', `/tasks/${f.otherTask.id}/status`, { status: 'COMPLETED' }],
        ['post', `/tasks/${f.otherTask.id}/complete`, {}],
        ['post', '/comments', { projectId: f.other.id, content: 'Should not exist' }],
      ];
      for (const [method, path, body] of attempts) {
        const res = await call(f.guest, f.ws, method, path, body);
        expect([path, res.status]).toEqual([path, 404]);
        expectGuestSafe(res.body);
      }
      expect(await admin.task.count({ where: { projectId: f.other.id } })).toBe(1);
      expect(await admin.taskComment.count({ where: { taskId: f.otherTask.id } })).toBe(1);
      expect(await admin.comment.count({ where: { projectId: f.other.id } })).toBe(1);
      expect((await admin.task.findUnique({ where: { id: f.otherTask.id } }))!.title).toBe(
        `${OTHER} task`,
      );
    });

    it('a guest changes only their own comments', async () => {
      const mine = await admin.taskComment.findFirst({
        where: { taskId: f.ownTask.id, authorId: f.guest.id },
      });
      const edited = await call(f.guest, f.ws, 'patch', `/tasks/comments/${mine!.id}`, {
        content: `${OWN} comment edited by the guest`,
      });
      expect(edited.status).toBe(200);

      const theirs = await call(f.guest, f.ws, 'patch', `/tasks/comments/${f.ownTaskComment.id}`, {
        content: 'Should not change',
      });
      expect(theirs.status).toBe(403);
      const elsewhere = await call(
        f.guest,
        f.ws,
        'patch',
        `/tasks/comments/${f.otherTaskComment.id}`,
        { content: 'Should not change' },
      );
      expect(elsewhere.status).toBe(404);
      expect(
        (await admin.taskComment.findUnique({ where: { id: f.ownTaskComment.id } }))!.content,
      ).toBe(`${OWN} task comment`);
    });

    it('a project viewer cannot write, even with the global ADMIN role', async () => {
      const before = {
        tasks: await admin.task.count({ where: { workspaceId: f.ws } }),
        taskComments: await admin.taskComment.count({ where: { workspaceId: f.ws } }),
        comments: await admin.comment.count({ where: { workspaceId: f.ws } }),
      };
      for (const user of [f.guestViewer, f.guestAdmin]) {
        const attempts: Array<['post' | 'patch', string, unknown]> = [
          ['post', '/tasks', { projectId: f.own.id, title: 'Should not exist' }],
          ['post', `/tasks/${f.ownTask.id}/comments`, { content: 'Should not exist' }],
          ['patch', `/tasks/${f.ownTask.id}`, { title: 'Should not change' }],
          ['patch', `/tasks/${f.ownTask.id}/status`, { status: 'IN_PROGRESS' }],
          ['post', `/tasks/${f.ownGuestTask.id}/complete`, {}],
          ['post', '/comments', { projectId: f.own.id, content: 'Should not exist' }],
        ];
        for (const [method, path, body] of attempts) {
          const res = await call(user, f.ws, method, path, body);
          expect([path, res.status]).toEqual([path, 403]);
        }
      }
      expect({
        tasks: await admin.task.count({ where: { workspaceId: f.ws } }),
        taskComments: await admin.taskComment.count({ where: { workspaceId: f.ws } }),
        comments: await admin.comment.count({ where: { workspaceId: f.ws } }),
      }).toEqual(before);
      expect((await admin.task.findUnique({ where: { id: f.ownTask.id } }))!.title).toBe(
        `${OWN} task`,
      );
    });

    it('the MCP tool functions apply the same write rule', async () => {
      const tools = h.toolsFor(f.ws);
      const created: any = await tools.createTask(f.guest, {
        projectId: f.own.id,
        title: `${OWN} task added through MCP`,
      } as any);
      expect(text(created)).toContain(`${OWN} task added through MCP`);
      const comment: any = await tools.addTaskComment(f.guest, {
        taskId: f.ownTask.id,
        content: `${OWN} comment through MCP`,
      });
      expect(text(comment)).toContain(`${OWN} comment through MCP`);

      const before = await admin.task.count({ where: { workspaceId: f.ws } });
      await expect(
        tools.createTask(f.guest, { projectId: f.other.id, title: 'Should not exist' } as any),
      ).rejects.toThrow();
      await expect(
        tools.addTaskComment(f.guest, { taskId: f.otherTask.id, content: 'Should not exist' }),
      ).rejects.toThrow();
      await expect(
        tools.updateTask(f.guest, { taskId: f.otherTask.id, title: 'Should not change' } as any),
      ).rejects.toThrow();
      await expect(
        tools.updateTask(f.guest, {
          taskId: f.ownTask.id,
          projectId: f.other.id,
        } as any),
      ).rejects.toThrow();
      for (const user of [f.guestViewer, f.guestAdmin]) {
        await expect(
          tools.createTask(user, { projectId: f.own.id, title: 'Should not exist' } as any),
        ).rejects.toThrow();
        await expect(
          tools.addTaskComment(user, { taskId: f.ownTask.id, content: 'Should not exist' }),
        ).rejects.toThrow();
        await expect(
          tools.updateTaskStatus(user, { taskId: f.ownTask.id, status: 'IN_PROGRESS' }),
        ).rejects.toThrow();
      }
      expect(await admin.task.count({ where: { workspaceId: f.ws } })).toBe(before);
      expect((await admin.task.findUnique({ where: { id: f.otherTask.id } }))!.projectId).toBe(
        f.other.id,
      );
    });
  });

  // ── The members API ─────────────────────────────────────────────────────

  describe('GET, POST and DELETE /projects/:id/members', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });
    const rowFor = (projectId: string, user: User) =>
      admin.projectMember.findUnique({
        where: { projectId_userKey: { projectId, userKey: user.keycloakId! } },
      });

    it('shows a member the full rows of a project they can read', async () => {
      for (const user of [f.owner, f.lead, f.member, f.viewer]) {
        const res = await get(user, f.ws, `/projects/${f.own.id}/members`);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(4);
        const row = res.body.find((r: any) => r.userKey === f.guest.keycloakId);
        expect(row).toMatchObject({
          role: ProjectRole.PROJECT_CONTRIBUTOR,
          addedByKey: f.owner.keycloakId,
          user: { id: f.guest.id, email: f.guest.email, lastName: 'guest' },
        });
      }
      // A plain member who is not on the project cannot read its members.
      expect((await get(f.bystander, f.ws, `/projects/${f.own.id}/members`)).status).toBe(404);
    });

    it('lets a workspace manager add an existing member, by e-mail or by key', async () => {
      const byEmail = await call(f.owner, f.ws, 'post', `/projects/${f.other.id}/members`, {
        email: f.member.email,
        role: ProjectRole.PROJECT_VIEWER,
      });
      expect(byEmail.status).toBe(201);
      expect(byEmail.body).toMatchObject({
        userKey: f.member.keycloakId,
        role: ProjectRole.PROJECT_VIEWER,
        addedByKey: f.owner.keycloakId,
      });
      expect(await rowFor(f.other.id, f.member)).toMatchObject({
        workspaceId: f.ws,
        role: ProjectRole.PROJECT_VIEWER,
      });

      // The same call again changes the role instead of failing.
      const byKey = await call(f.lead, f.ws, 'post', `/projects/${f.other.id}/members`, {
        userKey: f.member.keycloakId,
        role: ProjectRole.PROJECT_CONTRIBUTOR,
      });
      expect(byKey.status).toBe(201);
      expect((await rowFor(f.other.id, f.member))!.role).toBe(ProjectRole.PROJECT_CONTRIBUTOR);

      // The member now reads the second project through that row.
      expect((await get(f.member, f.ws, `/projects/${f.other.id}`)).status).toBe(200);
    });

    it('answers a clear 400 for someone who is not in the workspace yet', async () => {
      const stranger = await makeUser(null, 'stranger', UserRole.STAFF, null);
      for (const body of [
        { email: stranger.email, role: ProjectRole.PROJECT_VIEWER },
        { userKey: stranger.keycloakId, role: ProjectRole.PROJECT_VIEWER },
        { email: `nobody${DOMAIN}`, role: ProjectRole.PROJECT_VIEWER },
      ]) {
        const res = await call(f.owner, f.ws, 'post', `/projects/${f.own.id}/members`, body);
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/not a member of this workspace yet/);
      }
      expect(await rowFor(f.own.id, stranger)).toBeNull();
      // Bad input.
      for (const body of [
        { role: ProjectRole.PROJECT_VIEWER },
        { email: f.member.email, role: 'OWNER' },
        { email: f.member.email, userKey: f.member.keycloakId, role: ProjectRole.PROJECT_VIEWER },
      ]) {
        const res = await call(f.owner, f.ws, 'post', `/projects/${f.own.id}/members`, body);
        expect(res.status).toBe(400);
      }
    });

    it('refuses a plain member, a viewer and a guest who is not the project manager', async () => {
      const body = { email: f.bystander.email, role: ProjectRole.PROJECT_VIEWER };
      for (const user of [f.member, f.viewer, f.guest, f.guestViewer, f.guestAdmin]) {
        const res = await call(user, f.ws, 'post', `/projects/${f.own.id}/members`, body);
        expect([user.lastName, res.status]).toEqual([user.lastName, 403]);
        const removal = await call(
          user,
          f.ws,
          'delete',
          `/projects/${f.own.id}/members/${f.guestViewer.keycloakId}`,
        );
        expect([user.lastName, removal.status]).toEqual([user.lastName, 403]);
      }
      expect(await rowFor(f.own.id, f.bystander)).toBeNull();
      expect(await rowFor(f.own.id, f.guestViewer)).not.toBeNull();
      // And nobody manages a project they cannot read.
      const blind = await call(
        f.guestManager,
        f.ws,
        'post',
        `/projects/${f.other.id}/members`,
        body,
      );
      expect(blind.status).toBe(404);
    });

    it('lets a PROJECT_MANAGER, guest or member, add and remove people on that project', async () => {
      // A guest manager attaches only someone they have already been shown:
      // a colleague on another project the guest is on.
      const colleague = await makeUser(f.ws, 'colleague', UserRole.STAFF, WorkspaceRole.MEMBER);
      const shared = await admin.project.create({
        data: {
          workspaceId: f.ws,
          projectNumber: randomUUID(),
          title: `${OWN} shared project`,
          clientName: 'Synthetic client',
          createdById: f.owner.id,
        },
      });
      await addToProject(f.ws, shared.id, f.guestManager, ProjectRole.PROJECT_VIEWER, f.owner);
      await addToProject(f.ws, shared.id, colleague, ProjectRole.PROJECT_VIEWER, f.owner);

      const added = await call(f.guestManager, f.ws, 'post', `/projects/${f.own.id}/members`, {
        email: colleague.email,
        role: ProjectRole.PROJECT_VIEWER,
      });
      expect(added.status).toBe(201);
      expect(added.body).toEqual({ role: ProjectRole.PROJECT_VIEWER });
      expect(await rowFor(f.own.id, colleague)).not.toBeNull();

      // An owner adds the bystander for the removal below.
      expect(
        (
          await call(f.owner, f.ws, 'post', `/projects/${f.own.id}/members`, {
            email: f.bystander.email,
            role: ProjectRole.PROJECT_VIEWER,
          })
        ).status,
      ).toBe(201);

      // A guest manager is shown user ids, so removal accepts one.
      const removed = await call(
        f.guestManager,
        f.ws,
        'delete',
        `/projects/${f.own.id}/members/${f.bystander.id}`,
      );
      expect(removed.status).toBe(200);
      expect(await rowFor(f.own.id, f.bystander)).toBeNull();

      // A plain member who is made PROJECT_MANAGER gains the same right.
      await addToProject(f.ws, f.own.id, f.member, ProjectRole.PROJECT_MANAGER, f.owner);
      const byMember = await call(f.member, f.ws, 'post', `/projects/${f.own.id}/members`, {
        userKey: f.viewer.keycloakId,
        role: ProjectRole.PROJECT_CONTRIBUTOR,
      });
      expect(byMember.status).toBe(201);
      expect((await rowFor(f.own.id, f.viewer))!.addedByKey).toBe(f.member.keycloakId);
    });

    it('a guest manager gets one identical answer for everyone they may not attach', async () => {
      // Review 219dcb63 finding 1: no workspace membership oracle.
      const stranger = await makeUser(null, 'probe-stranger', UserRole.STAFF, null);
      const probes: Array<[string, Record<string, string>]> = [
        // The earlier test put member and viewer on OWN; lead is on no project.
        ['workspace member, never shown to the guest', { email: f.lead.email }],
        ['the same member by key', { userKey: f.lead.keycloakId! }],
        ['the workspace owner', { email: f.owner.email }],
        ['a user outside the workspace', { email: stranger.email }],
        ['an address nobody has', { email: `nobody-probe${DOMAIN}` }],
        ['a key nobody has', { userKey: randomUUID() }],
        ['a guest on no project of theirs', { email: f.guestNowhere.email }],
        // Visible to them on OWN, but a guest may never attach another guest.
        ['a guest on their own project', { email: f.guest.email }],
        ['themselves', { email: f.guestManager.email }],
      ];
      const answers: Array<[string, number, any]> = [];
      for (const [label, body] of probes) {
        const res = await call(f.guestManager, f.ws, 'post', `/projects/${f.own.id}/members`, {
          ...body,
          role: ProjectRole.PROJECT_MANAGER,
        });
        answers.push([label, res.status, res.body]);
      }
      const [, status, body] = answers[0];
      expect(status).toBe(403);
      expect(body.message).toMatch(/only someone who is already on one of their projects/);
      for (const answer of answers) expect(answer).toEqual([answer[0], status, body]);

      // Nothing was written: no new row, no role change.
      for (const person of [f.lead, f.owner, stranger, f.guestNowhere]) {
        expect(await rowFor(f.own.id, person)).toBeNull();
      }
      expect((await rowFor(f.own.id, f.guest))!.role).toBe(ProjectRole.PROJECT_CONTRIBUTOR);
      expect((await rowFor(f.own.id, f.guestManager))!.role).toBe(ProjectRole.PROJECT_MANAGER);

      // A workspace manager still gets the plain answers, as before.
      const byOwner = await call(f.owner, f.ws, 'post', `/projects/${f.own.id}/members`, {
        email: stranger.email,
        role: ProjectRole.PROJECT_VIEWER,
      });
      expect(byOwner.status).toBe(400);
      expect(byOwner.body.message).toMatch(/not a member of this workspace yet/);
    });

    it('removing a guest from their last project leaves the membership and shows them nothing', async () => {
      expect((await get(f.guestViewer, f.ws, `/projects/${f.own.id}`)).status).toBe(200);
      const removed = await call(
        f.owner,
        f.ws,
        'delete',
        `/projects/${f.own.id}/members/${f.guestViewer.keycloakId}`,
      );
      expect(removed.status).toBe(200);
      expect(removed.body).toEqual({ removed: true });

      expect((await get(f.guestViewer, f.ws, `/projects/${f.own.id}`)).status).toBe(404);
      expect((await get(f.guestViewer, f.ws, '/projects')).body.data).toEqual([]);
      expect((await get(f.guestViewer, f.ws, `/tasks/${f.ownTask.id}`)).status).toBe(404);
      // Revoking the membership belongs to the invitation step.
      expect(
        await admin.membership.findUnique({
          where: { userKey_workspaceId: { userKey: f.guestViewer.keycloakId!, workspaceId: f.ws } },
        }),
      ).toMatchObject({ role: WorkspaceRole.GUEST, status: 'ACTIVE' });

      const again = await call(
        f.owner,
        f.ws,
        'delete',
        `/projects/${f.own.id}/members/${f.guestViewer.keycloakId}`,
      );
      expect(again.status).toBe(404);
    });

    it('the existing role route sets a member to GUEST, and the change applies at once', async () => {
      // Before: a plain member reads the workspace roster and every task.
      expect((await get(f.bystander, f.ws, `/workspaces/${f.ws}/members`)).status).toBe(200);
      expect((await get(f.bystander, f.ws, '/tasks')).body.total).toBeGreaterThan(0);

      const res = await call(
        f.owner,
        f.ws,
        'patch',
        `/workspaces/${f.ws}/members/${f.bystander.keycloakId}`,
        { role: 'GUEST' },
      );
      expect(res.status).toBe(200);
      expect(res.body.role).toBe('GUEST');

      // After: only the project that holds a row for them (the second one).
      const list = await get(f.bystander, f.ws, '/projects');
      expect(ids(list.body.data)).toEqual([f.other.id]);
      const tasks = await get(f.bystander, f.ws, '/tasks');
      expect(ids(tasks.body.data)).toEqual([f.otherTask.id]);
      expect((await get(f.bystander, f.ws, `/workspaces/${f.ws}/members`)).status).toBe(403);
      expect((await get(f.bystander, f.ws, `/projects/${f.own.id}`)).status).toBe(404);

      // Only an owner may do this.
      const byLead = await call(
        f.lead,
        f.ws,
        'patch',
        `/workspaces/${f.ws}/members/${f.member.keycloakId}`,
        { role: 'GUEST' },
      );
      expect(byLead.status).toBe(403);
    });
  });

  describe('POST /workspaces/:id/members never changes an existing member', () => {
    // Review 219dcb63 finding 3: re-adding by e-mail used to overwrite the role.
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });
    const membershipOf = (user: User) =>
      admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: user.keycloakId!, workspaceId: f.ws } },
        select: { role: true, status: true },
      });
    const addMember = (user: User, body: Record<string, unknown>) =>
      call(user, f.ws, 'post', `/workspaces/${f.ws}/members`, body);

    it('the sole OWNER re-added as anything stays OWNER (409)', async () => {
      for (const role of ['MEMBER', 'ADMIN', 'VIEWER', 'GUEST']) {
        const res = await addMember(f.owner, { email: f.owner.email, role });
        expect([role, res.status]).toEqual([role, 409]);
        expect(res.body.message).toMatch(/already a member.*change role/);
      }
      expect(await membershipOf(f.owner)).toEqual({ role: 'OWNER', status: 'ACTIVE' });
    });

    it('an existing member keeps their role, even when the same role is asked for', async () => {
      for (const role of ['ADMIN', 'MEMBER', 'GUEST']) {
        const res = await addMember(f.owner, { email: f.lead.email.toUpperCase(), role });
        expect([role, res.status]).toEqual([role, 409]);
      }
      expect(await membershipOf(f.lead)).toEqual({ role: 'MANAGER', status: 'ACTIVE' });
    });

    it('a revoked member comes back with the requested role', async () => {
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: f.viewer.keycloakId!, workspaceId: f.ws } },
        data: { status: 'REVOKED', role: 'ADMIN' },
      });
      const res = await addMember(f.owner, { email: f.viewer.email, role: 'MEMBER' });
      // PO-1: the answer is the uniform 202 pending; the DB proves the return.
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ kind: 'pending', status: 'pending' });
      expect(await membershipOf(f.viewer)).toEqual({ role: 'MEMBER', status: 'ACTIVE' });
      // And a second add is now a conflict, not a role change.
      expect((await addMember(f.owner, { email: f.viewer.email, role: 'ADMIN' })).status).toBe(409);
      expect(await membershipOf(f.viewer)).toEqual({ role: 'MEMBER', status: 'ACTIVE' });
    });

    it('the last owner cannot be demoted through the role route either', async () => {
      for (const role of ['ADMIN', 'GUEST']) {
        const res = await call(
          f.owner,
          f.ws,
          'patch',
          `/workspaces/${f.ws}/members/${f.owner.keycloakId}`,
          { role },
        );
        expect([role, res.status]).toEqual([role, 400]);
        expect(res.body.message).toMatch(/last owner/);
      }
      expect(await membershipOf(f.owner)).toEqual({ role: 'OWNER', status: 'ACTIVE' });
    });
  });

  // ── Existing roles: concrete lists, before and after ────────────────────

  describe('existing roles get what they got before', () => {
    let f: Fixture;
    beforeAll(async () => {
      f = await fixture();
    });
    const allTasks = () => sorted(f.ownTask.id, f.ownSubtask.id, f.ownGuestTask.id, f.otherTask.id);
    const allDocuments = () => sorted(f.ownDocument.id, f.otherDocument.id, f.orphanDocument.id);
    const allProposals = () =>
      sorted(f.onOwn.id, f.onOther.id, f.unassigned.id, f.guestUnassigned.id);

    it('admin and workspace manager: every project, task, document, comment and proposal', async () => {
      for (const user of [f.owner, f.lead]) {
        const projects = await get(user, f.ws, '/projects');
        expect(ids(projects.body.data)).toEqual(sorted(f.own.id, f.other.id));
        // Unredacted, as before.
        expect(text(projects.body)).toContain(`client-contact${DOMAIN}`);
        expect(text(projects.body)).toContain(MONEY);
        for (const project of [f.own, f.other]) {
          const one = await get(user, f.ws, `/projects/${project.id}`);
          expect(one.status).toBe(200);
          expect(one.body.createdBy.email).toBe(f.owner.email);
        }
        expect((await get(user, f.ws, '/projects/stats/status')).body).toEqual({ NEW: 2 });

        const tasks = await get(user, f.ws, '/tasks');
        expect(ids(tasks.body.data)).toEqual(allTasks());
        const task = await get(user, f.ws, `/tasks/${f.ownTask.id}`);
        expect(task.body.openBlockers).toEqual([
          { id: f.otherTask.id, title: `${OTHER} task`, status: 'PENDING' },
        ]);
        expect(task.body.createdBy.email).toBe(f.owner.email);

        expect(ids((await get(user, f.ws, '/documents')).body.data)).toEqual(allDocuments());
        expect((await get(user, f.ws, `/documents/${f.orphanDocument.id}`)).status).toBe(200);
        expect(ids((await get(user, f.ws, `/comments/project/${f.other.id}`)).body)).toEqual([
          f.otherComment.id,
        ]);

        expect(ids((await get(user, f.ws, '/triage/proposals')).body)).toEqual(allProposals());
        expect(ids((await get(user, f.ws, '/triage/inbox')).body)).toEqual(
          sorted(f.unassigned.id, f.guestUnassigned.id),
        );
      }
    });

    it('a plain member: the project list and by-id stay narrow, everything else stays workspace-wide', async () => {
      const user = f.member; // assigned to the first project, nothing else

      // Narrow, exactly as before.
      const projects = await get(user, f.ws, '/projects');
      expect(ids(projects.body.data)).toEqual([f.own.id]);
      expect((await get(user, f.ws, `/projects/${f.own.id}`)).status).toBe(200);
      expect((await get(user, f.ws, `/projects/${f.other.id}`)).status).toBe(404);
      expect((await get(user, f.ws, '/projects/stats/status')).body).toEqual({ NEW: 1 });
      expect(ids((await get(user, f.ws, '/triage/proposals')).body)).toEqual([f.onOwn.id]);
      expect((await get(user, f.ws, '/triage/inbox')).body).toEqual([]);

      // Workspace-wide today, and still: these paths were NOT narrowed.
      const tasks = await get(user, f.ws, '/tasks');
      expect(ids(tasks.body.data)).toEqual(allTasks());
      expect(tasks.body.total).toBe(4);
      const otherTask = await get(user, f.ws, `/tasks/${f.otherTask.id}`);
      expect(otherTask.status).toBe(200);
      expect(otherTask.body.title).toBe(`${OTHER} task`);
      expect(ids((await get(user, f.ws, `/tasks/project/${f.other.id}`)).body)).toEqual([
        f.otherTask.id,
      ]);
      expect(ids((await get(user, f.ws, `/tasks/${f.otherTask.id}/comments`)).body)).toEqual([
        f.otherTaskComment.id,
      ]);
      const blocked = await get(user, f.ws, `/tasks/${f.ownTask.id}`);
      expect(blocked.body.openBlockers).toEqual([
        { id: f.otherTask.id, title: `${OTHER} task`, status: 'PENDING' },
      ]);
      expect((await get(user, f.ws, `/tasks/${f.ownTask.id}/dependencies`)).status).toBe(200);
      expect(ids((await get(user, f.ws, '/documents')).body.data)).toEqual(allDocuments());
      expect((await get(user, f.ws, `/documents/${f.otherDocument.id}`)).status).toBe(200);
      expect(ids((await get(user, f.ws, `/comments/project/${f.other.id}`)).body)).toEqual([
        f.otherComment.id,
      ]);
      expect((await get(user, f.ws, `/projects/${f.other.id}/budget`)).status).toBe(200);
      // Unredacted.
      expect(blocked.body.createdBy.email).toBe(f.owner.email);

      // Writes as before.
      const comment = await call(user, f.ws, 'post', `/tasks/${f.otherTask.id}/comments`, {
        content: 'A member comments anywhere in the workspace',
      });
      expect(comment.status).toBe(201);
    });

    it('a plain member also reads a project that holds a project_members row for them (new)', async () => {
      const user = f.bystander; // no assignment anywhere; a row on the second project
      const projects = await get(user, f.ws, '/projects');
      expect(ids(projects.body.data)).toEqual([f.other.id]);
      expect((await get(user, f.ws, `/projects/${f.other.id}`)).status).toBe(200);
      expect((await get(user, f.ws, `/projects/${f.own.id}`)).status).toBe(404);
      expect((await get(user, f.ws, '/projects/stats/status')).body).toEqual({ NEW: 1 });
      expect(ids((await get(user, f.ws, '/triage/proposals')).body)).toEqual([f.onOther.id]);
      const mcp = await h.toolsFor(f.ws).listMyProjects(user, {});
      expect(ids(mcp.projects)).toEqual([f.other.id]);
    });

    it('a workspace VIEWER reads every project (decision A), and still cannot write', async () => {
      const user = f.viewer; // STAFF, VIEWER, on no project
      // Before this change: an empty list, 404 by id, no proposals.
      const projects = await get(user, f.ws, '/projects');
      expect(ids(projects.body.data)).toEqual(sorted(f.own.id, f.other.id));
      for (const project of [f.own, f.other]) {
        expect((await get(user, f.ws, `/projects/${project.id}`)).status).toBe(200);
      }
      expect((await get(user, f.ws, '/projects/stats/status')).body).toEqual({ NEW: 2 });
      expect(ids((await get(user, f.ws, '/triage/proposals')).body)).toEqual(allProposals());
      // Unchanged: workspace-wide task and document reads, no writes.
      expect(ids((await get(user, f.ws, '/tasks')).body.data)).toEqual(allTasks());
      expect(ids((await get(user, f.ws, '/documents')).body.data)).toEqual(allDocuments());
      for (const [path, body] of [
        ['/tasks', { projectId: f.own.id, title: 'Should not exist' }],
        [`/tasks/${f.ownTask.id}/comments`, { content: 'Should not exist' }],
        ['/projects', { title: 'Should not exist', clientName: 'Synthetic' }],
      ] as Array<[string, unknown]>) {
        expect((await call(user, f.ws, 'post', path, body)).status).toBe(403);
      }
      // The MCP tools keep their own, narrower filter for a viewer.
      expect((await h.toolsFor(f.ws).listMyProjects(user, {})).projects).toEqual([]);
    });

    it('a portal CLIENT (a VIEWER membership) is still refused the internal project API', async () => {
      for (const path of ['/projects', `/projects/${f.own.id}`, '/tasks', '/triage/proposals']) {
        expect((await get(f.client, f.ws, path)).status).toBe(403);
      }
    });

    it('the MCP tools give a global ADMIN and a workspace manager what they gave before', async () => {
      const tools = h.toolsFor(f.ws);
      // Global ADMIN: everything.
      expect(ids((await tools.listMyProjects(f.owner, {})).projects)).toEqual(
        sorted(f.own.id, f.other.id),
      );
      // STAFF with a workspace MANAGER role: the MCP filter never looked at
      // the workspace role (assigned or created only), and still does not.
      expect((await tools.listMyProjects(f.lead, {})).projects).toEqual([]);
      // A plain member: the project assigned to them.
      expect(ids((await tools.listMyProjects(f.member, {})).projects)).toEqual([f.own.id]);
      await expect(tools.getProject(f.member, { id: f.other.id })).rejects.toThrow();
    });
  });

  // ── Row level security ──────────────────────────────────────────────────

  describe('project_members is fenced by workspace at the database', () => {
    it('a row of another workspace is invisible and cannot be written', async () => {
      const f = await fixture();
      const elsewhere = await makeWorkspace('elsewhere');
      const stranger = await makeUser(
        elsewhere.id,
        'elsewhere-owner',
        UserRole.ADMIN,
        WorkspaceRole.OWNER,
      );
      const foreign = await admin.project.create({
        data: {
          workspaceId: elsewhere.id,
          projectNumber: randomUUID(),
          title: `${FOREIGN} project`,
          clientName: 'Synthetic client',
          createdById: stranger.id,
        },
      });
      // The guest of the first workspace holds a row in the OTHER workspace.
      await addToProject(elsewhere.id, foreign.id, f.guest, ProjectRole.PROJECT_MANAGER, stranger);

      const keysIn = async (workspaceId: string) =>
        (
          await prisma.withWorkspace(workspaceId, '', (tx) =>
            tx.projectMember.findMany({ select: { projectId: true, workspaceId: true } }),
          )
        )
          .map((row) => `${row.workspaceId}:${row.projectId}`)
          .sort();

      const here = await keysIn(f.ws);
      expect(here.length).toBe(5);
      expect(here.every((key) => key.startsWith(`${f.ws}:`))).toBe(true);
      expect(here).not.toContain(`${elsewhere.id}:${foreign.id}`);
      expect(await keysIn(elsewhere.id)).toEqual([`${elsewhere.id}:${foreign.id}`]);

      // With no workspace set at all, the application role sees nothing.
      expect(await prisma.projectMember.findMany()).toEqual([]);

      // From inside the first workspace the foreign row cannot be read by key,
      // changed, deleted, or forged.
      await prisma.withWorkspace(f.ws, '', async (tx) => {
        const where = {
          projectId_userKey: { projectId: foreign.id, userKey: f.guest.keycloakId! },
        };
        expect(await tx.projectMember.findUnique({ where })).toBeNull();
        expect(
          (
            await tx.projectMember.updateMany({
              where: { projectId: foreign.id },
              data: { role: ProjectRole.PROJECT_VIEWER },
            })
          ).count,
        ).toBe(0);
        expect(
          (await tx.projectMember.deleteMany({ where: { projectId: foreign.id } })).count,
        ).toBe(0);
      });
      await expect(
        prisma.withWorkspace(f.ws, '', (tx) =>
          tx.projectMember.create({
            data: {
              projectId: f.own.id,
              userKey: stranger.keycloakId!,
              workspaceId: elsewhere.id,
              role: ProjectRole.PROJECT_VIEWER,
              addedByKey: f.owner.keycloakId!,
            },
          }),
        ),
      ).rejects.toThrow();
      expect(
        await admin.projectMember.findUnique({
          where: { projectId_userKey: { projectId: foreign.id, userKey: f.guest.keycloakId! } },
        }),
      ).toMatchObject({ role: ProjectRole.PROJECT_MANAGER, workspaceId: elsewhere.id });

      // Over HTTP: the row elsewhere gives the guest nothing here, and no way in there.
      const list = await get(f.guest, f.ws, '/projects');
      expect(ids(list.body.data)).toEqual([f.own.id]);
      expectGuestSafe(list.body);
      expect((await get(f.guest, f.ws, `/projects/${foreign.id}`)).status).toBe(404);
      expect((await get(f.guest, elsewhere.id, '/projects')).status).toBe(403);
      expect((await get(f.guest, elsewhere.id, `/projects/${foreign.id}`)).status).toBe(403);
    });

    it('deleting a project deletes its member rows', async () => {
      const f = await fixture();
      const scratch = await admin.project.create({
        data: {
          workspaceId: f.ws,
          projectNumber: randomUUID(),
          title: `${OTHER} scratch project`,
          clientName: 'Synthetic client',
          createdById: f.owner.id,
        },
      });
      await addToProject(f.ws, scratch.id, f.guest, ProjectRole.PROJECT_VIEWER, f.owner);
      await admin.project.delete({ where: { id: scratch.id } });
      expect(await admin.projectMember.count({ where: { projectId: scratch.id } })).toBe(0);
    });
  });
});
