import { PrismaClient } from '@prisma/client';
import { requestContext } from '../../../src/auth/web-app-session';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { ProjectOpsTools } from '../../../src/mcp/mcp.tools';
import {
  buildIso1App,
  createIso1Fixture,
  cleanupIso1Fixture,
  expectNoOther,
  Iso1Fixture,
  Iso1App,
  OTHER,
  RUNS,
  text,
} from './iso1.harness';

const suite = RUNS ? describe : describe.skip;

/**
 * Task ISO-1 — MCP write and read tools, cross-workspace fence.
 *
 * A signed-in MANAGER of workspace A calls the MCP tool functions addressed
 * at A (the requestWorkspaceId the guard would thread down) against objects
 * that exist ONLY in workspace B: the B objects must be refused, and not a
 * single row may be written to, read from, or changed in B. The suite runs on
 * PostgreSQL as the non-bypass application role, so the RLS GUC scope — not
 * an app-layer check alone — is what the test exercises.
 */
suite('ISO-1 MCP writes: workspace A cannot touch workspace B objects', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let f: Iso1Fixture;
  // Captured in beforeAll, immediately after the fixture exists, BEFORE any
  // tool call runs — the only snapshot the final "unchanged" test may compare
  // against.
  let beforeB: { project: any; task: any; doc: any };
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new PrismaClient({
      datasources: { db: { url: process.env.INVITATION_ADMIN_DATABASE_URL! } },
    });
    await admin.$connect();
    process.env.DATABASE_URL = process.env.INVITATION_APP_DATABASE_URL!;
    prisma = new PrismaService();
    await prisma.$connect();
    iso = await buildIso1App(prisma);
    f = await createIso1Fixture(admin);
    beforeB = {
      project: await admin.project.findUnique({ where: { id: f.projectB.id } }),
      task: await admin.task.findUnique({ where: { id: f.taskB } }),
      doc: await admin.document.findUnique({ where: { id: f.docB } }),
    };
  });

  afterAll(async () => {
    await iso?.app.close();
    if (f) await cleanupIso1Fixture(admin, f);
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it('get_project: B project is invisible to A, A project still readable', async () => {
    // managerA's global role is ADMIN: buildVisibilityFilter returns {} for
    // them, so the ONLY thing that can hide B's project is the RLS GUC. If
    // this passes, the fence is doing real work.
    expect(f.managerA.role).toBe('ADMIN');
    await expect(iso.toolsFor(f.wsA).getProject(f.managerA, { id: f.projectB.id })).rejects.toThrow(
      "Project not found or you don't have access",
    );
    await expect(
      iso.toolsFor(f.wsA).getProject(f.managerA, { projectNumber: f.projectB.projectNumber }),
    ).rejects.toThrow("Project not found or you don't have access");
    const own = await iso.toolsFor(f.wsA).getProject(f.managerA, { id: f.projectA.id });
    expect((own as any).id).toBe(f.projectA.id);
    expectNoOther(own);
  });

  it('list_project_tasks: B project refused, A project lists only A tasks', async () => {
    await expect(
      iso.toolsFor(f.wsA).listProjectTasks(f.managerA, { projectId: f.projectB.id }),
    ).rejects.toThrow("Project not found or you don't have access");
    const own: any = await iso.toolsFor(f.wsA).listProjectTasks(f.managerA, {
      projectId: f.projectA.id,
    });
    expect(own.project.id).toBe(f.projectA.id);
    expect(own.tasks.map((t: any) => t.id)).toEqual([f.taskA]);
    expectNoOther(own);
  });

  it('list_my_projects: A sees exactly A projects, never the B marker', async () => {
    const mine: any = await iso.toolsFor(f.wsA).listMyProjects(f.managerA, {});
    expect(mine.projects.map((p: any) => p.id)).toEqual([f.projectA.id]);
    expectNoOther(mine);
  });

  it('one user keeps interleaved workspace reads separate under a bypass role', async () => {
    const [role] = await admin.$queryRaw<Array<{ bypass: boolean }>>`
      SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user
    `;
    expect(role.bypass).toBe(true);

    let releaseA!: () => void;
    const mayReadA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let enteredA!: () => void;
    const inA = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    let call = 0;
    const workspace = {
      resolveAuthorized: async () => (++call === 1 ? f.wsA : f.wsB),
      projectCaller: async () => null,
      runForUser: async (_user: unknown, fn: (tx: any) => Promise<any>, workspaceId: string) => {
        if (workspaceId === f.wsA) {
          enteredA();
          await mayReadA;
        }
        return admin.$transaction((tx) => fn(tx));
      },
    } as any;
    const tools = new ProjectOpsTools(
      admin as any,
      {} as any,
      { log: () => {}, warn: () => {} } as any,
      {} as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    const first = tools.listMyProjects(f.managerA, {});
    await inA;
    const second = await tools.listMyProjects(f.managerA, {});
    releaseA();
    const initial = await first;
    expect(initial.projects.map((project: any) => project.id)).toContain(f.projectA.id);
    expect(initial.projects.map((project: any) => project.id)).not.toContain(f.projectB.id);
    expect(second.projects.map((project: any) => project.id)).toContain(f.projectB.id);
    expect(second.projects.map((project: any) => project.id)).not.toContain(f.projectA.id);
  });

  it('create_task: a task for B project is refused and nothing lands in B', async () => {
    const before = await admin.task.count({ where: { workspaceId: f.wsB } });
    await expect(
      iso.toolsFor(f.wsA).createTask(f.managerA, {
        projectId: f.projectB.id,
        title: 'should not exist in B',
      }),
    ).rejects.toThrow(/Project not found or no access/);
    expect(await admin.task.count({ where: { workspaceId: f.wsB } })).toBe(before);
    expect(
      await admin.task.findFirst({
        where: { workspaceId: f.wsB, title: 'should not exist in B' },
      }),
    ).toBeNull();

    const created: any = await iso.toolsFor(f.wsA).createTask(f.managerA, {
      projectId: f.projectA.id,
      title: 'A task created over MCP',
    });
    expect(created.title).toBe('A task created over MCP');
    expect(await admin.task.count({ where: { workspaceId: f.wsB } })).toBe(before);
  });

  it('update_task + update_task_status: B task refused and unchanged', async () => {
    // The rejection must come from RLS, not from app-layer checks on the id.
    // managerA is a global ADMIN, so buildVisibilityFilter is {}; the only
    // thing that can hide B's task from the lookup is the RLS GUC.
    const before = await admin.task.findUnique({ where: { id: f.taskB } });
    await expect(
      iso.toolsFor(f.wsA).updateTask(f.managerA, { taskId: f.taskB, title: 'renamed by A' }),
    ).rejects.toThrow('Task not found or no access');
    await expect(
      iso.toolsFor(f.wsA).updateTaskStatus(f.managerA, { taskId: f.taskB, status: 'COMPLETED' }),
    ).rejects.toThrow('Task not found or no access');
    const after = await admin.task.findUnique({ where: { id: f.taskB } });
    expect(after).toEqual(before);
  });

  it('add_task_comment: B task comment refused, A task comment still works', async () => {
    const before = await admin.taskComment.count({ where: { workspaceId: f.wsB } });
    await expect(
      iso.toolsFor(f.wsA).addTaskComment(f.managerA, { taskId: f.taskB, content: 'leak attempt' }),
    ).rejects.toThrow("Task not found or you don't have access");
    expect(await admin.taskComment.count({ where: { workspaceId: f.wsB } })).toBe(before);

    const comment: any = await iso.toolsFor(f.wsA).addTaskComment(f.managerA, {
      taskId: f.taskA,
      content: 'A comment over MCP',
    });
    expect(comment.content).toBe('A comment over MCP');
    expectNoOther(comment);
  });

  it('update_project_status + update_project: B project refused and unchanged', async () => {
    const before = await admin.project.findUnique({ where: { id: f.projectB.id } });
    await expect(
      iso.toolsFor(f.wsA).updateProjectStatus(f.managerA, {
        id: f.projectB.id,
        status: 'COMPLETED',
      }),
    ).rejects.toThrow('Project not found or no access');
    await expect(
      iso.toolsFor(f.wsA).updateProject(f.managerA, { id: f.projectB.id, title: 'renamed by A' }),
    ).rejects.toThrow('Project not found or no access');
    const after = await admin.project.findUnique({ where: { id: f.projectB.id } });
    expect(after).toEqual(before);
  });

  it('create_project: lands in A (the addressed workspace), never in B', async () => {
    const before = await admin.project.count({ where: { workspaceId: f.wsB } });
    const created: any = await iso.toolsFor(f.wsA).createProject(f.managerA, {
      title: 'ISO-1 A new project',
      clientName: 'Synthetic client',
    });
    expect(created.title).toBe('ISO-1 A new project');
    expect(await admin.project.findUnique({ where: { id: created.id } })).toMatchObject({
      workspaceId: f.wsA,
    });
    expect(await admin.project.count({ where: { workspaceId: f.wsB } })).toBe(before);
  });

  it('upload_document: B project refused and no document lands in B', async () => {
    const before = await admin.document.count({ where: { workspaceId: f.wsB } });
    await expect(
      iso.toolsFor(f.wsA).uploadDocument(f.managerA, {
        projectId: f.projectB.id,
        fileName: 'leak.txt',
        content: 'secret',
        mimeType: 'text/plain',
      }),
    ).rejects.toThrow('Project not found or no access');
    expect(await admin.document.count({ where: { workspaceId: f.wsB } })).toBe(before);
  });

  it('update_document: B document refused and unchanged', async () => {
    const before = await admin.document.findUnique({ where: { id: f.docB } });
    await expect(
      iso.toolsFor(f.wsA).updateDocument(f.managerA, {
        documentId: f.docB,
        description: 'leak attempt',
      }),
    ).rejects.toThrow("Document not found or you don't have access");
    const after = await admin.document.findUnique({ where: { id: f.docB } });
    expect(after).toEqual(before);
  });

  it('get_document_content: B document refused with no content leak', async () => {
    await expect(
      iso.toolsFor(f.wsA).getDocumentContent(f.managerA, { documentId: f.docB }),
    ).rejects.toThrow("Document not found or you don't have access");
    await expect(
      iso.toolsFor(f.wsA).getDocumentContent(f.managerA, {
        fileName: `${OTHER}-b.txt`,
        projectNumber: f.projectB.projectNumber,
      }),
    ).rejects.toThrow("Document not found or you don't have access");
  });

  it('create_organization + update_organization: B org invisible to A', async () => {
    const org = await admin.organization.create({
      data: {
        workspaceId: f.wsB,
        name: `${OTHER} org`,
        type: 'BUSINESS',
        createdById: f.managerB.id,
      },
    });
    const created: any = await iso.toolsFor(f.wsA).createOrganization(f.managerA, {
      name: 'ISO-1 A org',
      type: 'BUSINESS',
    });
    expect(created.name).toBe('ISO-1 A org');
    expect(await admin.organization.findUnique({ where: { id: created.id } })).toMatchObject({
      workspaceId: f.wsA,
    });

    await expect(
      iso.toolsFor(f.wsA).updateOrganization(f.managerA, { id: org.id, name: 'renamed by A' }),
    ).rejects.toThrow(`Organization '${org.id}' not found.`);
    expect((await admin.organization.findUnique({ where: { id: org.id } }))!.name).toBe(
      `${OTHER} org`,
    );
  });

  it('update_time_entry: B entry not found for A; A entry still updatable', async () => {
    // The harness wires the real TimeTrackingDeps, so updateTimeEntry runs the
    // real service: TimeEntryService.update -> loadOwned(tx, workspaceId, ...)
    // scopes the lookup to the addressed workspace (A). B's entry must come
    // back as not-found — a real RLS + workspace predicate refusal, not the
    // "time tracking not enabled" short-circuit.
    const entryB = await admin.timeEntry.create({
      data: {
        workspaceId: f.wsB,
        userId: f.managerB.id,
        projectId: f.projectB.id,
        description: `${OTHER} time entry`,
        startedAt: new Date('2026-11-02T09:00:00Z'),
        endedAt: new Date('2026-11-02T10:00:00Z'),
        durationSeconds: 3600,
      },
    });
    const entryBefore = await admin.timeEntry.findUnique({ where: { id: entryB.id } });
    await expect(
      iso.toolsFor(f.wsA).updateTimeEntry(f.managerA, {
        id: entryB.id,
        description: 'leak',
      }),
    ).rejects.toThrow(`Time entry ${entryB.id} not found`);
    const entryAfter = await admin.timeEntry.findUnique({ where: { id: entryB.id } });
    expect(entryAfter).toEqual(entryBefore);

    // Positive control: A's own entry is loaded and updated through the same
    // code path, so the refusal above is the workspace fence, not a broken
    // time-tracking dependency.
    const entryA = await admin.timeEntry.create({
      data: {
        workspaceId: f.wsA,
        userId: f.managerA.id,
        projectId: f.projectA.id,
        description: 'ISO-1 A time entry',
        startedAt: new Date('2026-11-02T09:00:00Z'),
        endedAt: new Date('2026-11-02T10:00:00Z'),
        durationSeconds: 3600,
      },
    });
    const updated: any = await iso.toolsFor(f.wsA).updateTimeEntry(f.managerA, {
      id: entryA.id,
      description: 'A entry updated over MCP',
    });
    expect(updated.id).toBe(entryA.id);
    expect(updated.description).toBe('A entry updated over MCP');
  });

  it('member tools addressed at A never read or change B members', async () => {
    await admin.membership.updateMany({
      where: { workspaceId: f.wsA, userKey: MembershipService.membershipKey(f.managerA) },
      data: { role: 'OWNER' },
    });
    const memberB = await admin.membership.findFirst({
      where: { workspaceId: f.wsB },
    });
    expect(memberB).not.toBeNull();

    const roster: any = await iso.toolsFor(f.wsA).listMembers(f.managerA, {});
    expectNoOther(roster);
    const rows = roster.members ?? roster;
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.userKey).not.toBe(memberB!.userKey);
    }

    // resolveWorkspace resolves to A (the caller's active workspace); the
    // service then looks for the target in A and finds nothing — B's member
    // is invisible to A's roster.
    await expect(
      requestContext.run({ request: { callerClass: 'H-OTHER' } as any }, () =>
        iso.toolsFor(f.wsA).updateMemberRole(f.managerA, {
          userKey: memberB!.userKey,
          role: 'VIEWER',
        }),
      ),
    ).rejects.toThrow('only allowed from the Project-Ops web app');
    expect(
      (await admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
      }))!.role,
    ).toBe('MANAGER');

    await expect(
      requestContext.run({ request: { callerClass: 'H-OTHER' } as any }, () =>
        iso.toolsFor(f.wsA).removeMember(f.managerA, { userKey: memberB!.userKey }),
      ),
    ).rejects.toThrow('only allowed from the Project-Ops web app');
    expect(
      await admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
      }),
    ).not.toBeNull();

    const inviteEmail = `iso1-${Date.now()}@iso1.example.com`;
    const workspaceIds = [f.wsA, f.wsB];
    const beforeInvitations = await admin.workspaceInvitation.count({
      where: { workspaceId: { in: workspaceIds }, email: inviteEmail },
    });
    const beforeMemberships = await admin.membership.count({
      where: { workspaceId: { in: workspaceIds } },
    });
    await expect(
      requestContext.run({ request: { callerClass: 'H-OTHER' } as any }, () =>
        iso.toolsFor(f.wsA).inviteMember(f.managerA, {
          email: inviteEmail,
          role: 'MEMBER',
        }),
      ),
    ).rejects.toThrow('only allowed from the Project-Ops web app');
    expect(
      await admin.workspaceInvitation.count({
        where: { workspaceId: { in: workspaceIds }, email: inviteEmail },
      }),
    ).toBe(beforeInvitations);
    expect(
      await admin.membership.count({
        where: { workspaceId: { in: workspaceIds } },
      }),
    ).toBe(beforeMemberships);
    expect(
      await admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
      }),
    ).toEqual(memberB);
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(beforeB.project).not.toBeNull();
    expect(beforeB.task).not.toBeNull();
    expect(beforeB.doc).not.toBeNull();
    expect(await admin.project.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.task.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.document.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.taskComment.count({ where: { workspaceId: f.wsB } })).toBe(0);
    const after = {
      project: await admin.project.findUnique({ where: { id: f.projectB.id } }),
      task: await admin.task.findUnique({ where: { id: f.taskB } }),
      doc: await admin.document.findUnique({ where: { id: f.docB } }),
    };
    expect(after.project).toEqual(beforeB.project);
    expect(after.task).toEqual(beforeB.task);
    expect(after.doc).toEqual(beforeB.doc);
    expect(text(after.project)).toContain(OTHER);
    expect(text(after.task)).toContain(OTHER);
    expect(text(after.doc)).toContain(OTHER);
  });
});
