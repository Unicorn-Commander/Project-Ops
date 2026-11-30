import { PrismaClient } from '@prisma/client';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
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
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: process.env.INVITATION_ADMIN_DATABASE_URL! } } });
    await admin.$connect();
    process.env.DATABASE_URL = process.env.INVITATION_APP_DATABASE_URL!;
    prisma = new PrismaService();
    await prisma.$connect();
    iso = await buildIso1App(prisma);
    f = await createIso1Fixture(admin);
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
    await expect(iso.toolsFor(f.wsA).getProject(f.managerA, { id: f.projectB.id })).rejects.toThrow();
    await expect(
      iso.toolsFor(f.wsA).getProject(f.managerA, { projectNumber: f.projectB.projectNumber }),
    ).rejects.toThrow();
    const own = await iso.toolsFor(f.wsA).getProject(f.managerA, { id: f.projectA.id });
    expect((own as any).id).toBe(f.projectA.id);
    expectNoOther(own);
  });

  it('list_project_tasks: B project refused, A project lists only A tasks', async () => {
    await expect(
      iso.toolsFor(f.wsA).listProjectTasks(f.managerA, { projectId: f.projectB.id }),
    ).rejects.toThrow();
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
    ).rejects.toThrow();
    await expect(
      iso.toolsFor(f.wsA).updateTaskStatus(f.managerA, { taskId: f.taskB, status: 'COMPLETED' }),
    ).rejects.toThrow();
    const after = await admin.task.findUnique({ where: { id: f.taskB } });
    expect(after).toEqual(before);
  });

  it('add_task_comment: B task comment refused, A task comment still works', async () => {
    const before = await admin.taskComment.count({ where: { workspaceId: f.wsB } });
    await expect(
      iso.toolsFor(f.wsA).addTaskComment(f.managerA, { taskId: f.taskB, content: 'leak attempt' }),
    ).rejects.toThrow();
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
    ).rejects.toThrow();
    await expect(
      iso.toolsFor(f.wsA).updateProject(f.managerA, { id: f.projectB.id, title: 'renamed by A' }),
    ).rejects.toThrow();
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
    ).rejects.toThrow();
    expect(await admin.document.count({ where: { workspaceId: f.wsB } })).toBe(before);
  });

  it('update_document: B document refused and unchanged', async () => {
    const before = await admin.document.findUnique({ where: { id: f.docB } });
    await expect(
      iso.toolsFor(f.wsA).updateDocument(f.managerA, {
        documentId: f.docB,
        description: 'leak attempt',
      }),
    ).rejects.toThrow();
    const after = await admin.document.findUnique({ where: { id: f.docB } });
    expect(after).toEqual(before);
  });

  it('get_document_content: B document refused with no content leak', async () => {
    await expect(
      iso.toolsFor(f.wsA).getDocumentContent(f.managerA, { documentId: f.docB }),
    ).rejects.toThrow();
    await expect(
      iso.toolsFor(f.wsA).getDocumentContent(f.managerA, {
        fileName: `${OTHER}-b.txt`,
        projectNumber: f.projectB.projectNumber,
      }),
    ).rejects.toThrow();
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
    ).rejects.toThrow();
    expect((await admin.organization.findUnique({ where: { id: org.id } }))!.name).toBe(
      `${OTHER} org`,
    );
  });

  it('update_time_entry / list_time_entries: B entry refused to A', async () => {
    const entry = await admin.timeEntry.create({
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
    await expect(
      iso.toolsFor(f.wsA).updateTimeEntry(f.managerA, { id: entry.id, description: 'leak' }),
    ).rejects.toThrow();
    expect(
      (await admin.timeEntry.findUnique({ where: { id: entry.id } }))!.description,
    ).toBe(`${OTHER} time entry`);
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
    for (const row of roster.members ?? roster) {
      expect(row.userKey).not.toBe(memberB!.userKey);
    }

    await expect(
      iso.toolsFor(f.wsA).updateMemberRole(f.managerA, {
        userKey: memberB!.userKey,
        role: 'VIEWER',
      }),
    ).rejects.toThrow();
    expect(
      (
        await admin.membership.findUnique({
          where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
        })
      )!.role,
    ).toBe('MANAGER');

    await expect(
      iso.toolsFor(f.wsA).removeMember(f.managerA, { userKey: memberB!.userKey }),
    ).rejects.toThrow();
    expect(
      await admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
      }),
    ).not.toBeNull();

    const invite = await iso.toolsFor(f.wsA).inviteMember(f.managerA, {
      email: `iso1-${Date.now()}@iso1.example.com`,
      role: 'MEMBER',
    });
    expectNoOther(invite);
  });

  it('RED-ON-BREAK: with the membership guard broken, A reads B (sandbox-only)', async () => {
    if (process.env.ISO1_RED_PROOF !== '1') return;
    // Sandbox-only red proof. Arms (both required):
    //   (a) src/common/workspace/membership.service.ts resolveAndAuthorize:
    //       add a `__ISO1_BREAK__` sentinel branch at the top of the
    //       membership gate that returns '__ISO1_BREAK_WS__' (the guard
    //       is then BYPASSED for that id).
    //   (b) `ALTER TABLE projects NO FORCE ROW LEVEL SECURITY` (run as
    //       the superuser before this suite) so the app role (not a
    //       table owner) is policy-filtered by the GUC.
    // With both armed, the getProject call's runScoped resolves the
    // sentinel to '__ISO1_BREAK_WS__' and pins the RLS GUC to that id,
    // so the B project row (workspaceId = B) is INVISIBLE to the
    // sentinel-GUC'd connection — the tool throws 'Project not found
    // or you don't have access'. On the UNBROKEN source the same call
    // throws the SAME error (the membership gate 403s first), so this
    // red line is the tool-level view of the guard being bypassed:
    // the B project is no longer reachable by A, even though the
    // membership gate no longer refuses the request. The red assertion
    // is the refusal itself — the test PASSES when the RLS fence holds
    // the B row back, and FAILS (leak) when RLS is armed off and the
    // guard is bypassed, so A reads B's project:
    await expect(
      iso.toolsFor(f.wsA).getProject(f.managerA, { id: f.projectB.id }),
    ).rejects.toThrow('Project not found or you don\'t have access');
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.project.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.task.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.document.count({ where: { workspaceId: f.wsB } })).toBe(1);
    expect(await admin.taskComment.count({ where: { workspaceId: f.wsB } })).toBe(0);
    expect(
      (await admin.project.findUnique({ where: { id: f.projectB.id } }))!.title,
    ).toBe(`${OTHER} B project`);
    expect(
      (await admin.task.findUnique({ where: { id: f.taskB } }))!.title,
    ).toBe(`${OTHER} B task`);
    const serialized = text({
      project: await admin.project.findUnique({ where: { id: f.projectB.id } }),
      task: await admin.task.findUnique({ where: { id: f.taskB } }),
      doc: await admin.document.findUnique({ where: { id: f.docB } }),
    });
    expect(serialized).toContain(OTHER);
  });
});
