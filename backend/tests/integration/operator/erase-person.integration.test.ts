import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Prisma, PrismaClient } from '@prisma/client';
import { erasePerson, formatErasure } from '../../../src/operator/erase-person';

const url = process.env.PO_ERASE_TEST_DATABASE_URL;
if (process.env.CI === 'true' && !url) {
  throw new Error('PO_ERASE_TEST_DATABASE_URL is required in CI');
}
const suite = url ? describe : describe.skip;
type Rows = Record<string, any[]>;
suite('PO-ERASE-1 scratch PostgreSQL', () => {
  let db: PrismaClient;
  let id: string, key: string, other: string, ws: string, outside: string;
  let rob: string;
  let project: string, task: string;
  const run = (apply = false, allWorkspaces = false) =>
    erasePerson(db, { userId: id, workspaceId: ws, apply, allWorkspaces, holdCheck: 'none-found' });
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['dist/operator/cli.js', 'erase-person', '--user', id, '--workspace', ws, ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: url! },
      },
    );
  function probeTransaction(
    wrap: (tx: Prisma.TransactionClient) => Prisma.TransactionClient,
  ): PrismaClient {
    return new Proxy(db, {
      get(target, property) {
        if (property === '$transaction') {
          return (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: any) =>
            db.$transaction((tx) => work(wrap(tx)), options);
        }
        return Reflect.get(target, property);
      },
    });
  }
  async function snapshot(): Promise<Rows> {
    const tables = await db.$queryRaw<
      { tablename: string }[]
    >`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
    const result: Rows = {};
    for (const { tablename } of tables) {
      const [row] = await db.$queryRaw<{ rows: any[] }[]>(
        Prisma.sql`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) AS rows FROM ${Prisma.raw(`"${tablename}"`)} t`,
      );
      result[tablename] = row.rows;
    }
    return result;
  }
  beforeAll(async () => {
    const parsed = new URL(url!);
    const unixSocket = parsed.searchParams.get('host')?.startsWith('/');
    const ciService =
      process.env.CI === 'true' &&
      parsed.hostname === 'postgres' &&
      parsed.port === '5432' &&
      parsed.pathname === '/po_erase_ci' &&
      !parsed.searchParams.has('host');
    if (!/^\/po_erase_[a-z0-9_]+$/.test(parsed.pathname) || (!unixSocket && !ciService)) {
      throw new Error(
        'Tests require a dedicated po_erase_* scratch database over a Unix socket or the CI PostgreSQL service',
      );
    }
    db = new PrismaClient({ datasources: { db: { url: url! } }, log: [] });
    // A configured but unreachable database must fail the suite, never skip it.
    await db.$connect();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });
  beforeEach(async () => {
    id = randomUUID();
    key = randomUUID();
    other = randomUUID();
    ws = randomUUID();
    outside = randomUUID();
    for (const workspaceId of [ws, outside])
      await db.workspace.create({
        data: { id: workspaceId, slug: workspaceId, displayName: 'Fictional workspace' },
      });
    for (const userId of [id, other])
      await db.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          username: userId,
          firstName: 'Fictional',
          lastName: 'Person',
          keycloakId: userId === id ? key : null,
          password: 'fictional-hash',
          role: 'ADMIN',
          localLoginAllowed: true,
          forcePasswordChange: true,
          lastLoginAt: new Date('2026-01-01'),
          notificationPreferences: { label: 'fictional preference' },
          weeklyCapacityHours: 35,
        },
      });
    await db.membership.create({
      data: { userKey: key, workspaceId: ws, role: 'OWNER', isDefault: true },
    });
    // A future fence must never move backwards; the id key is deliberately missing in ws.
    await db.membership.create({
      data: {
        userKey: id,
        workspaceId: outside,
        status: 'REVOKED',
        revokedAt: new Date('2099-01-01'),
      },
    });
    const p = await db.project.create({
      data: {
        workspaceId: ws,
        projectNumber: id,
        title: 'Fixture',
        clientName: 'Example organization',
        createdById: id,
        assignedToId: id,
      },
    });
    project = p.id;
    const t = await db.task.create({
      data: {
        workspaceId: ws,
        projectId: project,
        title: 'Fixture',
        createdById: id,
        assignedToId: id,
      },
    });
    task = t.id;
    const second = await db.task.create({
      data: { workspaceId: ws, projectId: project, title: 'Other task', createdById: other },
    });
    await db.organization.create({
      data: { workspaceId: ws, name: 'Example organization', type: 'BUSINESS', createdById: id },
    });
    await db.contact.create({
      data: {
        workspaceId: ws,
        firstName: 'Fictional',
        lastName: 'Person',
        email: `${id}@example.com`,
        userId: id,
        createdById: other,
        phone: 'fictional',
        company: 'Example',
        address: 'Example road',
        city: 'Example',
        state: 'Example',
        zipCode: 'fictional',
        taxId: 'fictional',
        notes: 'fictional',
        portalAccessEnabled: true,
        invitationToken: randomUUID(),
        invitationSentAt: new Date(),
      },
    });
    await db.contact.create({
      data: {
        workspaceId: ws,
        firstName: 'Unrelated',
        lastName: 'Person',
        email: `${other}@example.com`,
        createdById: id,
      },
    });
    await db.organizationContact.create({
      data: {
        workspaceId: ws,
        firstName: 'Fictional',
        lastName: 'Person',
        email: `${id}@example.com`,
        userId: id,
        createdById: id,
        phone: 'fictional',
        mobilePhone: 'fictional',
        title: 'Example',
        department: 'Example',
        notes: 'fictional',
        metadata: { fictional: true },
        portalAccessEnabled: true,
        isPrimaryContact: true,
      },
    });
    await db.comment.create({
      data: { workspaceId: ws, projectId: project, authorId: id, content: 'Keep this text' },
    });
    await db.taskComment.create({
      data: { workspaceId: ws, taskId: task, authorId: id, content: 'Keep this task text' },
    });
    await db.document.create({
      data: {
        workspaceId: ws,
        projectId: project,
        uploadedById: id,
        fileName: 'example.txt',
        fileSize: 12,
        mimeType: 'text/plain',
        s3Key: randomUUID(),
        s3Bucket: 'fictional',
        tags: [],
      },
    });
    await db.internalApproval.create({
      data: {
        workspaceId: ws,
        projectId: project,
        approverId: id,
        entity: 'task',
        entityRef: task,
        versionHash: 'fictional',
        decision: 'APPROVE',
        reason: 'Keep audit decision',
      },
    });
    await db.timeEntry.create({
      data: {
        workspaceId: ws,
        projectId: project,
        userId: id,
        approvedById: id,
        startedAt: new Date('2026-01-01'),
        endedAt: new Date('2026-01-02'),
        durationSeconds: 3600,
        billableAmount: 125,
        billed: true,
        lockedAt: new Date(),
        invoiceRef: 'fictional-invoice',
        approvalStatus: 'APPROVED',
      },
    });
    await db.timesheetPeriod.create({
      data: {
        workspaceId: ws,
        userId: id,
        approvedById: id,
        periodStart: new Date('2026-01-01'),
        periodEnd: new Date('2026-01-07'),
        status: 'APPROVED',
      },
    });
    await db.billingRate.create({
      data: {
        workspaceId: ws,
        userId: id,
        createdById: id,
        scopeType: 'USER',
        billRate: 125,
        costRate: 75,
      },
    });
    await db.auditLog.create({
      data: {
        workspaceId: ws,
        userId: id,
        action: 'UPDATE',
        resource: 'fixture',
        details: { keep: 'audit history' },
      },
    });
    await db.personalAccessToken.create({
      data: {
        workspaceId: ws,
        userId: id,
        name: 'Fictional PAT',
        tokenHash: randomUUID(),
        scopes: [],
      },
    });
    for (const userId of [id, other])
      await db.notification.create({
        data: { workspaceId: ws, userId, actorId: key, type: 'fixture', title: 'Fixture' },
      });
    await db.savedView.create({
      data: { workspaceId: ws, userId: id, scope: 'tasks', name: 'Fixture', config: {} },
    });
    for (const userKey of [id, key, other])
      await db.projectMember.create({
        data: {
          workspaceId: ws,
          projectId: project,
          userKey,
          addedByKey: key,
          role: 'PROJECT_CONTRIBUTOR',
        },
      });
    for (const status of ['pending', 'accepted'])
      await db.workspaceInvitation.create({
        data: {
          workspaceId: ws,
          email: `${id}@example.com`,
          status,
          createdByKey: key,
          acceptedByKey: id,
          tokenHash: randomUUID(),
          expiresAt: new Date('2099-01-01'),
        },
      });
    await db.taskDependency.create({
      data: { workspaceId: ws, predecessorId: task, successorId: second.id, createdById: id },
    });
    await db.customFieldDefinition.create({
      data: {
        workspaceId: ws,
        entity: 'TASK',
        key: 'fictional',
        label: 'Fixture',
        type: 'TEXT',
        createdById: id,
      },
    });
    await db.automationRule.create({
      data: {
        workspaceId: ws,
        name: 'Fixture',
        trigger: 'TASK_CREATED',
        actions: [],
        createdById: id,
      },
    });
    await db.webhookEndpoint.create({
      data: {
        workspaceId: ws,
        url: 'https://example.com',
        secret: 'fictional-only',
        events: [],
        createdById: id,
      },
    });
    await db.approval.create({
      data: {
        workspaceId: ws,
        entityType: 'DELIVERABLE',
        entityId: task,
        requestedById: id,
        status: 'APPROVED',
        decisionNote: 'Keep decision',
      },
    });
    await db.triageProposal.create({
      data: {
        workspaceId: ws,
        rawText: 'Keep text',
        proposedTitle: 'Fixture',
        createdById: id,
        reviewedById: key,
      },
    });
    await db.agentEvent.create({
      data: {
        workspaceId: ws,
        actorKind: 'USER',
        actorKey: key,
        actorLabel: 'Fixture',
        via: 'GUI',
        action: 'fixture',
      },
    });
    await db.loginAttemptWindow.create({
      data: { accountKey: randomUUID().replace(/-/g, '').repeat(2) },
    });
    // R1-1: a neighbor person in the second workspace whose addresses are
    // superstrings of the erased address. Exact email matching must leave
    // every row below byte-identical; a substring match would scrub them.
    rob = randomUUID();
    await db.user.create({
      data: {
        id: rob,
        email: `${rob}@example.com`,
        username: rob,
        firstName: 'Rob',
        lastName: 'Neighbor',
      },
    });
    await db.membership.create({
      data: { userKey: rob, workspaceId: outside, role: 'MEMBER', status: 'ACTIVE' },
    });
    const robProject = await db.project.create({
      data: {
        workspaceId: outside,
        projectNumber: rob,
        title: 'Neighbor fixture',
        clientName: 'Example neighbor',
        clientEmail: `billing.${id}@example.com`,
        createdById: rob,
      },
    });
    await db.contact.create({
      data: {
        workspaceId: outside,
        firstName: 'Rob',
        lastName: 'Neighbor',
        email: `rob.${id}@example.com`,
        createdById: rob,
      },
    });
    await db.organizationContact.create({
      data: {
        workspaceId: outside,
        firstName: 'Rob',
        lastName: 'Neighbor',
        email: `${id}@example.com.au`,
        createdById: rob,
      },
    });
    await db.workspaceInvitation.create({
      data: {
        workspaceId: outside,
        email: `news+${id}@example.com.au`,
        status: 'pending',
        createdByKey: rob,
        tokenHash: randomUUID(),
        expiresAt: new Date('2099-01-01'),
      },
    });
    await db.projectMember.create({
      data: {
        workspaceId: outside,
        projectId: robProject.id,
        userKey: rob,
        addedByKey: rob,
        role: 'PROJECT_CONTRIBUTOR',
      },
    });
    await db.notification.create({
      data: { workspaceId: outside, userId: rob, type: 'fixture', title: 'Neighbor fixture' },
    });
  });

  it('defaults to dry-run: every row and count stays identical; output has no PII', async () => {
    const before = await snapshot();
    const result = await run();
    expect(await snapshot()).toEqual(before);
    expect(result.applied).toBe(false);
    expect(result.counts.find((r) => r.table === 'users')?.count).toBe(1);
    const output = formatErasure(id, result);
    for (const hidden of [id, key, `${id}@example.com`, 'Fictional', 'fictional-hash'])
      expect(output).not.toContain(hidden);
    const command = cli();
    expect(command.status).toBe(0);
    expect(command.stdout).toBe(output + '\n');
    expect(command.stderr).toBe('');
    expect(await snapshot()).toEqual(before);
  });

  it('enforces PostgreSQL read-only against an injected dry-run write', async () => {
    const before = await snapshot();
    let attempted = false;
    const injected = probeTransaction(
      (tx) =>
        new Proxy(tx, {
          get(target, property) {
            if (property === '$queryRaw')
              return async (query: Prisma.Sql, ...values: any[]) => {
                if (!attempted) {
                  attempted = true;
                  await target.$executeRaw`UPDATE users SET "isActive" = false WHERE id = ${id}`;
                }
                return target.$queryRaw(query, ...values);
              };
            return Reflect.get(target, property);
          },
        }),
    );
    await expect(erasePerson(injected, { userId: id, workspaceId: ws })).rejects.toThrow(
      /read-only transaction/i,
    );
    expect(attempted).toBe(true);
    expect(await snapshot()).toEqual(before);
  });

  it('plans and scrubs unlinked email matches while listing retained audit details', async () => {
    // Keep the linked profiles and add separate profiles for the same email.
    await db.contact.updateMany({
      where: { userId: id },
      data: { email: `linked-${id}@example.com` },
    });
    const email = `  ${id.toUpperCase()}@EXAMPLE.COM  `;
    const data = {
      workspaceId: ws,
      firstName: 'Fictional',
      lastName: 'Person',
      email,
      phone: 'fictional',
      notes: 'fictional',
      createdById: other,
    };
    const contact = await db.contact.create({ data });
    const orgContact = await db.organizationContact.create({ data });
    await db.project.update({ where: { id: project }, data: { clientEmail: email } });
    const previousAuditCount = (await run()).counts.find((r) =>
      r.action.startsWith('details: KEPT'),
    )!.count;
    const audit = await db.auditLog.create({
      data: {
        workspaceId: ws,
        action: 'UPDATE',
        resource: 'fixture',
        resourceId: project,
        details: { email: `${id.toUpperCase()}@EXAMPLE.COM` },
      },
    });
    const before = await snapshot();
    const plan = await run();
    expect(await snapshot()).toEqual(before);
    for (const table of ['contacts', 'organization_contacts']) {
      expect(
        plan.counts.find(
          (r) => r.table === table && r.action.startsWith('unlinked normalized email'),
        )?.count,
      ).toBe(1);
    }
    expect(plan.counts.find((r) => r.action.startsWith('clientEmail:'))?.count).toBe(1);
    expect(plan.counts.find((r) => r.action.startsWith('details: KEPT'))?.count).toBe(
      previousAuditCount + 1,
    );
    await run(true);
    for (const row of [
      await db.contact.findUniqueOrThrow({ where: { id: contact.id } }),
      await db.organizationContact.findUniqueOrThrow({ where: { id: orgContact.id } }),
    ]) {
      expect(row).toMatchObject({
        userId: null,
        firstName: 'Erased user',
        lastName: 'Erased user',
        phone: null,
        notes: null,
        isActive: false,
        portalAccessEnabled: false,
      });
      expect(row.email).toMatch(/^erased\+.+@invalid$/);
      expect(row.email).not.toContain('example.com');
    }
    expect((await db.project.findUniqueOrThrow({ where: { id: project } })).clientEmail).toBeNull();
    expect(await db.auditLog.findUniqueOrThrow({ where: { id: audit.id } })).toEqual(audit);
    // Two different contact rows for this person must not collide on UNIQUE email.
    const linked = await db.contact.findFirstOrThrow({
      where: { workspaceId: ws, id: { not: contact.id }, firstName: 'Erased user' },
    });
    expect(linked.email).not.toBe(
      (await db.contact.findUniqueOrThrow({ where: { id: contact.id } })).email,
    );
  });

  it('leaves the neighbor person with superstring addresses byte-identical after apply', async () => {
    // Every row the neighbor owns must survive the erasure byte-identical.
    // If any email match degraded to a substring match (ILIKE '%'||email||'%'),
    // the superstring rows below would be scrubbed and this test would fail.
    const owned: Record<string, (row: any) => boolean> = {
      users: (r) => r.id === rob,
      memberships: (r) => r.userKey === rob,
      projects: (r) => r.createdById === rob,
      contacts: (r) => r.createdById === rob,
      organization_contacts: (r) => r.createdById === rob,
      workspace_invitations: (r) => r.createdByKey === rob,
      project_members: (r) => r.userKey === rob,
      notifications: (r) => r.userId === rob,
    };
    const before = await snapshot();
    for (const [table, isOwned] of Object.entries(owned))
      expect(before[table].filter(isOwned)).toHaveLength(1);
    expect(
      before.projects.find((r) => r.createdById === rob).clientEmail,
    ).toContain(`${id}@example.com`);
    expect(before.contacts.find((r) => r.createdById === rob).email).toContain(
      `${id}@example.com`,
    );
    expect((await run(true)).applied).toBe(true);
    const after = await snapshot();
    for (const [table, isOwned] of Object.entries(owned))
      expect(after[table].filter(isOwned)).toEqual(before[table].filter(isOwned));
  });

  it('requires an explicit hold check before apply with zero writes or ledger rows', async () => {
    const before = await snapshot();
    for (const holdCheck of [undefined, '', '   ']) {
      await expect(
        erasePerson(db, { userId: id, workspaceId: ws, apply: true, holdCheck }),
      ).rejects.toThrow('--hold-check');
    }
    const command = cli('--apply');
    expect(command.status).toBe(1);
    expect(command.stderr).toContain('--hold-check');
    expect(await snapshot()).toEqual(before);
  });

  it('refuses an unrelated ledger workspace even with all-workspaces and zero writes', async () => {
    const unrelated = await db.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Unrelated fixture' },
    });
    const before = await snapshot();
    for (const apply of [false, true]) {
      await expect(
        erasePerson(db, {
          userId: id,
          workspaceId: unrelated.id,
          apply,
          allWorkspaces: true,
          holdCheck: 'none-found',
        }),
      ).rejects.toThrow('membership history');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('accepts a ledger workspace with only revoked membership history', async () => {
    expect(
      (
        await erasePerson(db, {
          userId: id,
          workspaceId: outside,
          apply: true,
          allWorkspaces: true,
          holdCheck: 'none-found',
        })
      ).applied,
    ).toBe(true);
    expect(
      await db.auditLog.count({ where: { workspaceId: outside, resource: 'person-erasure-v1' } }),
    ).toBe(1);
  });

  it('records an explicit Legal-Ops reference in the ledger', async () => {
    await erasePerson(db, {
      userId: id,
      workspaceId: ws,
      apply: true,
      holdCheck: 'MATTER-fixture-123',
    });
    const ledger = await db.auditLog.findFirstOrThrow({
      where: { workspaceId: ws, resource: 'person-erasure-v1' },
    });
    expect(ledger.details).toMatchObject({ holdCheck: 'MATTER-fixture-123' });
  });

  it('applies exactly the planned columns and preserves all other rows and values', async () => {
    const before = await snapshot();
    const plan = await run();
    const result = await run(true);
    expect(result.counts).toEqual(plan.counts);
    expect(result.applied).toBe(true);
    const after = await snapshot();
    const expected = structuredClone(before);
    const email = `erased+${id}@invalid`;
    const edit = (table: string, column: string, value: unknown, replacement: unknown) => {
      for (const row of expected[table]) if (row[column] === value) row[column] = replacement;
    };
    for (const [table, column] of [
      ['projects', 'assignedToId'],
      ['tasks', 'assignedToId'],
      ['audit_logs', 'userId'],
      ['time_entries', 'approvedById'],
      ['timesheet_periods', 'approvedById'],
    ])
      edit(table, column, id, null);
    for (const [table, column] of [
      ['project_members', 'addedByKey'],
      ['workspace_invitations', 'createdByKey'],
      ['workspace_invitations', 'acceptedByKey'],
      ['task_dependencies', 'createdById'],
      ['custom_field_definitions', 'createdById'],
      ['automation_rules', 'createdById'],
      ['webhook_endpoints', 'createdById'],
      ['approvals', 'requestedById'],
      ['triage_proposals', 'createdById'],
      ['agent_events', 'actorKey'],
    ]) {
      for (const value of [id, key]) edit(table, column, value, 'erased-user');
    }
    for (const value of [id, key]) {
      edit('notifications', 'actorId', value, null);
      edit('triage_proposals', 'reviewedById', value, null);
    }
    for (const table of ['personal_access_tokens', 'notifications', 'saved_views'])
      expected[table] = expected[table].filter((r) => r.userId !== id);
    expected.project_members = expected.project_members.filter(
      (r) => ![id, key].includes(r.userKey),
    );
    const user = expected.users.find((r) => r.id === id)!;
    Object.assign(user, {
      email,
      username: `erased-${id}`,
      firstName: 'Erased user',
      lastName: 'Erased user',
      keycloakId: null,
      password: null,
      lastLoginAt: null,
      notificationPreferences: null,
      weeklyCapacityHours: null,
      forcePasswordChange: false,
      localLoginAllowed: false,
      isActive: false,
      role: 'CLIENT',
      tokenVersion: user.tokenVersion + 1,
      updatedAt: after.users.find((r) => r.id === id)!.updatedAt,
    });
    for (const table of ['contacts', 'organization_contacts']) {
      const contact = expected[table].find((r) => r.userId === id)!;
      Object.assign(contact, {
        userId: null,
        firstName: 'Erased user',
        lastName: 'Erased user',
        email: email.replace('@invalid', `+contact-${contact.id}@invalid`),
        phone: null,
        notes: null,
        isActive: false,
        portalAccessEnabled: false,
      });
      const cleared =
        table === 'contacts'
          ? [
              'company',
              'address',
              'city',
              'state',
              'zipCode',
              'taxId',
              'invitationSentAt',
              'invitationToken',
            ]
          : ['mobilePhone', 'title', 'department', 'metadata', 'preferredContactMethod'];
      for (const field of cleared) contact[field] = null;
      if (table === 'organization_contacts')
        Object.assign(contact, { isPrimaryContact: false, notificationsEnabled: false });
    }
    for (const invitation of expected.workspace_invitations.filter(
      (r) => r.email === `${id}@example.com`,
    )) {
      Object.assign(invitation, {
        email,
        tokenHash: `erased:${invitation.id}`,
        status: invitation.status === 'pending' ? 'revoked' : invitation.status,
      });
    }
    const tombstones = after.memberships.filter((r) => [id, key].includes(r.userKey));
    expect(tombstones).toHaveLength(4);
    for (const row of tombstones) {
      expect(row.status).toBe('REVOKED');
      expect(row.isDefault).toBe(false);
      expect(row.revokedAt).not.toBeNull();
      const previous = before.memberships.find(
        (r) => r.userKey === row.userKey && r.workspaceId === row.workspaceId,
      );
      if (previous?.revokedAt)
        expect(new Date(row.revokedAt).getTime()).toBeGreaterThanOrEqual(
          new Date(previous.revokedAt).getTime(),
        );
      if (previous)
        expect(row).toEqual({
          ...previous,
          status: 'REVOKED',
          isDefault: false,
          revokedAt: row.revokedAt,
        });
    }
    expected.memberships = [
      ...expected.memberships.filter((r) => ![id, key].includes(r.userKey)),
      ...tombstones,
    ];
    const ledger = after.audit_logs.filter(
      (r) =>
        r.resource === 'person-erasure-v1' &&
        r.resourceId === createHash('sha256').update(id).digest('hex'),
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      userId: null,
      ipAddress: null,
      userAgent: null,
      action: 'DELETE',
      workspaceId: ws,
      details: {
        version: 1,
        holdCheck: 'none-found',
        allWorkspaces: false,
        counts: result.counts,
      },
    });
    expect(ledger[0].details).not.toHaveProperty('user');
    for (const raw of [id, id.slice(0, 8), key, `${id}@example.com`])
      expect(JSON.stringify(ledger)).not.toContain(raw);
    expected.audit_logs.push(...ledger);
    // Full database comparison catches accidental edits, deletes and insertions,
    // including money fields, append-only approvals and unrelated people.
    // Compare objects rather than JSON key insertion order.
    for (const table of Object.keys(expected)) {
      expect(after[table]).toHaveLength(expected[table].length);
      expect(after[table]).toEqual(expect.arrayContaining(expected[table]));
    }
    expect(Object.keys(after)).toEqual(Object.keys(expected));
  });

  it.each(['ACTIVE', 'SUSPENDED'] as const)(
    'refuses %s outside membership through either key, with zero writes',
    async (status) => {
      if (status === 'ACTIVE')
        await db.membership.create({ data: { userKey: key, workspaceId: outside, status } });
      else
        await db.membership.update({
          where: { userKey_workspaceId: { userKey: id, workspaceId: outside } },
          data: { status },
        });
      const before = await snapshot();
      await expect(run()).rejects.toThrow('Other-workspace');
      await expect(run(true)).rejects.toThrow('Other-workspace');
      const command = cli('--apply', '--hold-check', 'none-found');
      expect(command.status).toBe(1);
      expect(command.stderr).toContain('--all-workspaces');
      expect(command.stderr).not.toContain(id);
      expect(await snapshot()).toEqual(before);
      expect((await run(true, true)).applied).toBe(true);
      expect(
        await db.membership.count({
          where: { userKey: { in: [id, key] }, status: { not: 'REVOKED' } },
        }),
      ).toBe(0);
    },
  );

  it('erases two users sharing an eight-character prefix without email collisions', async () => {
    const samePrefix = id.slice(0, 8) + randomUUID().slice(8);
    await db.user.create({
      data: {
        id: samePrefix,
        email: `${samePrefix}@example.com`,
        username: samePrefix,
        firstName: 'Second',
        lastName: 'Fixture',
      },
    });
    await db.membership.create({ data: { userKey: samePrefix, workspaceId: ws } });
    await db.contact.create({
      data: {
        workspaceId: ws,
        firstName: 'Second',
        lastName: 'Fixture',
        email: `${samePrefix}@example.com`,
        userId: samePrefix,
        createdById: other,
      },
    });
    await run(true);
    expect(
      (
        await erasePerson(db, {
          userId: samePrefix,
          workspaceId: ws,
          apply: true,
          holdCheck: 'none-found',
        })
      ).applied,
    ).toBe(true);
    for (const userId of [id, samePrefix]) {
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(
        `erased+${userId}@invalid`,
      );
    }
  });

  it('second apply is a no-op, including ledger, tokenVersion and fence clocks', async () => {
    await run(true);
    const before = await snapshot();
    expect(await run(true)).toEqual({ applied: false, counts: [], alreadyErased: true });
    const command = cli('--apply', '--hold-check', 'none-found');
    expect(command.status).toBe(0);
    expect(command.stdout).toContain('already erased; no writes');
    expect(await snapshot()).toEqual(before);
  });

  it.each(['agent_events', 'projects', 'users'])(
    'read-back rolls back if the %s update leaves an original identity behind',
    async (table) => {
      const before = await snapshot();
      let suppressed = false;
      const faulty = probeTransaction(
        (tx) =>
          new Proxy(tx, {
            get(target, property) {
              if (property === '$executeRaw')
                return (query: Prisma.Sql, ...values: any[]) => {
                  if (query.sql?.startsWith(`UPDATE "${table}"`)) {
                    suppressed = true;
                    return Promise.resolve(0);
                  }
                  return target.$executeRaw(query, ...values);
                };
              return Reflect.get(target, property);
            },
          }),
      );
      await expect(
        erasePerson(faulty, { userId: id, workspaceId: ws, apply: true, holdCheck: 'none-found' }),
      ).rejects.toThrow('read-back failed');
      expect(suppressed).toBe(true);
      expect(await snapshot()).toEqual(before);
    },
  );

  it('pseudonymizes usage events under both identity keys while preserving usage', async () => {
    await db.agentEvent.create({
      data: {
        workspaceId: ws,
        actorKind: 'USER',
        actorKey: id,
        actorLabel: 'Fixture',
        via: 'GUI',
        action: 'fixture',
      },
    });
    const before = await db.agentEvent.findMany({
      where: { workspaceId: ws },
      orderBy: { id: 'asc' },
    });
    await run(true);
    expect(
      await db.agentEvent.findMany({ where: { workspaceId: ws }, orderBy: { id: 'asc' } }),
    ).toEqual(before.map((row) => ({ ...row, actorKey: 'erased-user' })));
  });

  it('rolls back every earlier write if the ledger insert fails', async () => {
    const before = await snapshot();
    const failLedger = db.$extends({
      query: {
        auditLog: {
          create() {
            throw new Error('fixture ledger failure');
          },
        },
      },
    });
    await expect(
      erasePerson(failLedger as unknown as PrismaClient, {
        userId: id,
        workspaceId: ws,
        apply: true,
        holdCheck: 'none-found',
      }),
    ).rejects.toThrow('fixture ledger failure');
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a tenant-limited runtime role before planning or writing', async () => {
    // The scratch database carries no reusable app login, so the suite mints
    // its own dedicated NOBYPASSRLS NOSUPERUSER role: random name, random
    // password (never printed), dropped in teardown. It owns memberships and
    // users for the length of the test so LOCK TABLE reaches the role guard
    // instead of failing earlier on table permissions; ownership is restored
    // before the snapshot check.
    const role = `po_erase_limited_${randomBytes(6).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    const dbName = new URL(url!).pathname.slice(1);
    await db.$executeRawUnsafe(
      `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`,
    );
    await db.$executeRawUnsafe(`GRANT CONNECT ON DATABASE "${dbName}" TO "${role}"`);
    await db.$executeRawUnsafe(`ALTER TABLE "memberships" OWNER TO "${role}"`);
    await db.$executeRawUnsafe(`ALTER TABLE "users" OWNER TO "${role}"`);
    const limitedUrl = new URL(url!);
    limitedUrl.username = role;
    limitedUrl.password = password;
    const limited = new PrismaClient({
      datasources: { db: { url: limitedUrl.toString() } },
      log: [],
    });
    const before = await snapshot();
    try {
      for (const apply of [false, true]) {
        await expect(
          erasePerson(limited, { userId: id, workspaceId: ws, apply, holdCheck: 'none-found' }),
        ).rejects.toThrow('BYPASSRLS');
      }
    } finally {
      await limited.$disconnect();
      await db.$executeRawUnsafe(`ALTER TABLE "memberships" OWNER TO current_user`);
      await db.$executeRawUnsafe(`ALTER TABLE "users" OWNER TO current_user`);
      await db.$executeRawUnsafe(`REVOKE CONNECT ON DATABASE "${dbName}" FROM "${role}"`);
      await db.$executeRawUnsafe(`DROP ROLE "${role}"`);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('rejects unknown CLI flags without echoing their values or writing', async () => {
    const before = await snapshot();
    const command = cli('--execute', 'fictional@example.com');
    expect(command.status).toBe(1);
    expect(command.stderr).not.toContain('fictional@example.com');
    expect(await snapshot()).toEqual(before);
  });
});
