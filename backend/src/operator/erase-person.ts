import { createHash } from 'node:crypto';
import { Prisma, PrismaClient, User } from '@prisma/client';

export class EraseRefusal extends Error {}
export interface EraseOptions {
  userId: string;
  workspaceId: string;
  apply?: boolean;
  holdCheck?: string;
  allWorkspaces?: boolean;
}
export interface EraseCount {
  table: string;
  action: string;
  count: number;
}
interface Rule {
  table: string;
  where: Prisma.Sql;
  action: string;
  write?: Prisma.Sql;
  remaining?: Prisma.Sql;
}
// Identifiers below are source constants, never command arguments or stored values.
const ident = (name: string) => Prisma.raw(`"${name}"`);
const ERASED = 'Erased user';
const SENTINEL = 'erased-user';
const shortId = (id: string) => id.slice(0, 8);
const emailFor = (id: string) => `erased+${shortId(id)}@invalid`;

function rulesFor(user: User): Rule[] {
  const keys = [...new Set([user.id, user.keycloakId].filter((v): v is string => !!v))];
  const rules: Rule[] = [];
  const match = (column: string, soft = false) =>
    soft
      ? Prisma.sql`${ident(column)} IN (${Prisma.join(keys)})`
      : Prisma.sql`${ident(column)} = ${user.id}`;
  const columnRule = (
    table: string,
    column: string,
    action: 'keep' | 'null' | 'sentinel',
    soft = false,
  ) => {
    const where = match(column, soft);
    rules.push({
      table,
      where,
      action: `${column}: ${action === 'keep' ? 'keep (anonymized user)' : action}`,
      write:
        action === 'keep'
          ? undefined
          : Prisma.sql`UPDATE ${ident(table)} SET ${ident(column)} = ${action === 'null' ? null : SENTINEL} WHERE ${where}`,
    });
  };
  for (const [table, column] of [
    ['projects', 'createdById'],
    ['contacts', 'createdById'],
    ['organizations', 'createdById'],
    ['organization_contacts', 'createdById'],
    ['internal_approvals', 'approverId'],
    ['comments', 'authorId'],
    ['documents', 'uploadedById'],
    ['task_comments', 'authorId'],
    ['tasks', 'createdById'],
    ['time_entries', 'userId'],
    ['timesheet_periods', 'userId'],
    ['billing_rates', 'createdById'],
    ['billing_rates', 'userId'],
  ])
    columnRule(table, column, 'keep');
  for (const [table, column] of [
    ['projects', 'assignedToId'],
    ['tasks', 'assignedToId'],
    ['audit_logs', 'userId'],
    ['time_entries', 'approvedById'],
    ['timesheet_periods', 'approvedById'],
  ])
    columnRule(table, column, 'null');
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
  ])
    columnRule(table, column, 'sentinel', true);
  columnRule('triage_proposals', 'reviewedById', 'null', true);
  columnRule('notifications', 'actorId', 'null', true);
  columnRule('agent_events', 'actorKey', 'sentinel', true);
  for (const [table, column, soft] of [
    ['personal_access_tokens', 'userId', false],
    ['notifications', 'userId', false],
    ['saved_views', 'userId', false],
    ['project_members', 'userKey', true],
  ] as const) {
    const where = match(column, soft);
    rules.push({
      table,
      where,
      action: `${column}: delete rows${table === 'personal_access_tokens' ? ' (revoke first)' : ''}`,
      write: Prisma.sql`DELETE FROM ${ident(table)} WHERE ${where}`,
    });
  }
  const scrub = (
    table: string,
    where: Prisma.Sql,
    data: Record<string, string | boolean | number | null | Prisma.Sql>,
    extra: Prisma.Sql[] = [],
    scope = '',
  ) => {
    const assignments = Object.entries(data).map(
      ([column, value]) => Prisma.sql`${ident(column)} = ${value}`,
    );
    rules.push({
      table,
      where,
      action:
        (scope ? `${scope}; ` : '') +
        Object.entries(data)
          .map(
            ([column, value]) =>
              `${column}: ${value === null ? 'null' : typeof value === 'boolean' ? value : 'anonymize'}`,
          )
          .join(', ') +
        (extra.length ? ', role: CLIENT, tokenVersion: increment, updatedAt: now' : ''),
      write: Prisma.sql`UPDATE ${ident(table)} SET ${Prisma.join([...assignments, ...extra])} WHERE ${where}`,
      // The user row itself remains as the provenance tombstone. Check its
      // scrubbed fields rather than requiring its primary key to disappear.
      remaining:
        table === 'users'
          ? Prisma.sql`${where} AND (${Prisma.join(
              Object.entries(data).map(
                ([column, value]) => Prisma.sql`${ident(column)} IS DISTINCT FROM ${value}`,
              ),
              ' OR ',
            )})`
          : where,
    });
  };
  const emailMatch = (column: string) =>
    Prisma.sql`lower(trim(${ident(column)})) = ${user.email.trim().toLowerCase()}`;
  for (const { where, scope } of [
    { where: match('userId'), scope: 'linked userId' },
    {
      where: Prisma.sql`"userId" IS NULL AND ${emailMatch('email')}`,
      scope: 'unlinked normalized email',
    },
  ]) {
    scrub(
      'contacts',
      where,
      {
        userId: null,
        firstName: ERASED,
        lastName: ERASED,
        email: Prisma.sql`${emailFor(user.id).replace('@invalid', '')} || '+contact-' || id || '@invalid'`,
        phone: null,
        company: null,
        address: null,
        city: null,
        state: null,
        zipCode: null,
        taxId: null,
        notes: null,
        isActive: false,
        portalAccessEnabled: false,
        invitationSentAt: null,
        invitationToken: null,
      },
      [],
      scope,
    );
    scrub(
      'organization_contacts',
      where,
      {
        userId: null,
        firstName: ERASED,
        lastName: ERASED,
        email: Prisma.sql`${emailFor(user.id).replace('@invalid', '')} || '+contact-' || id || '@invalid'`,
        phone: null,
        mobilePhone: null,
        title: null,
        department: null,
        notes: null,
        metadata: null,
        isActive: false,
        isPrimaryContact: false,
        portalAccessEnabled: false,
        preferredContactMethod: null,
        notificationsEnabled: false,
      },
      [],
      scope,
    );
  }
  rules.push({
    table: 'projects',
    where: emailMatch('clientEmail'),
    action: 'clientEmail: null (normalized email match)',
    write: Prisma.sql`UPDATE projects SET "clientEmail" = NULL WHERE ${emailMatch('clientEmail')}`,
  });
  const auditTerms = [
    user.email.trim().toLowerCase(),
    `${user.firstName} ${user.lastName}`.trim().toLowerCase(),
  ].filter(Boolean);
  rules.push({
    table: 'audit_logs',
    where: Prisma.sql`(${Prisma.join(
      auditTerms.map((term) => Prisma.sql`strpos(lower(details::text), ${term}) > 0`),
      ' OR ',
    )})`,
    action: 'details: KEPT (email or full name match; append-only audit)',
  });
  const invited = Prisma.sql`lower(trim(email)) = ${user.email.trim().toLowerCase()}`;
  rules.push({
    table: 'workspace_invitations',
    where: invited,
    action: 'email: anonymize, tokenHash: invalidate, status: revoke pending',
    write: Prisma.sql`UPDATE workspace_invitations SET email = ${emailFor(user.id)},
      "tokenHash" = 'erased:' || id, status = CASE WHEN status = 'pending' THEN 'revoked' ELSE status END
      WHERE ${invited}`,
  });
  scrub(
    'users',
    Prisma.sql`id = ${user.id}`,
    {
      email: emailFor(user.id),
      username: `erased-${user.id}`,
      firstName: ERASED,
      lastName: ERASED,
      keycloakId: null,
      password: null,
      lastLoginAt: null,
      notificationPreferences: null,
      weeklyCapacityHours: null,
      forcePasswordChange: false,
      localLoginAllowed: false,
      isActive: false,
    },
    [
      Prisma.sql`role = 'CLIENT'`,
      Prisma.sql`"tokenVersion" = "tokenVersion" + 1`,
      Prisma.sql`"updatedAt" = CURRENT_TIMESTAMP`,
    ],
  );
  return rules;
}

export async function erasePerson(
  db: PrismaClient,
  opts: EraseOptions,
): Promise<{ applied: boolean; counts: EraseCount[]; alreadyErased?: boolean }> {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(opts.userId) || !opts.workspaceId) {
    throw new EraseRefusal('A user id and workspace id are required');
  }
  if (opts.apply && !opts.holdCheck?.trim()) {
    throw new EraseRefusal('--apply requires --hold-check <reference|none-found>');
  }
  return db.$transaction(
    async (tx) => {
      if (!opts.apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      else {
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        // Fence membership inserts as well as existing rows, including both keys.
        // A lock timeout or serialization conflict aborts the entire command.
        await tx.$executeRaw`LOCK TABLE memberships, users IN SHARE ROW EXCLUSIVE MODE`;
      }
      const roles = await tx.$queryRaw<
        { allowed: boolean }[]
      >`SELECT (rolsuper OR rolbypassrls) AS allowed FROM pg_roles WHERE rolname = current_user`;
      if (!roles[0]?.allowed)
        throw new EraseRefusal('An operator database role with BYPASSRLS is required');
      const user = await tx.user.findUnique({ where: { id: opts.userId } });
      if (!user) throw new EraseRefusal('User not found');
      if (!(await tx.workspace.findUnique({ where: { id: opts.workspaceId } })))
        throw new EraseRefusal('Workspace not found');
      const keys = [...new Set([user.id, user.keycloakId].filter((v): v is string => !!v))];
      const memberships = await tx.membership.findMany({ where: { userKey: { in: keys } } });
      if (!memberships.some((m) => m.workspaceId === opts.workspaceId)) {
        throw new EraseRefusal('Workspace has no membership history for this person');
      }
      if (
        !opts.allWorkspaces &&
        memberships.some((m) => m.workspaceId !== opts.workspaceId && m.status !== 'REVOKED')
      ) {
        throw new EraseRefusal('Other-workspace membership exists; use --all-workspaces');
      }
      const resourceId = createHash('sha256').update(user.id).digest('hex');
      const ledger = await tx.auditLog.findFirst({
        where: { resource: 'person-erasure-v1', resourceId, action: 'DELETE' },
        select: { id: true },
      });
      if (ledger) return { applied: false, counts: [], alreadyErased: true };
      const projects = await tx.projectMember.findMany({
        where: { userKey: { in: keys } },
        select: { workspaceId: true },
      });
      const invitations = await tx.workspaceInvitation.findMany({
        where: {
          OR: [
            { email: { equals: user.email.trim(), mode: 'insensitive' } },
            { acceptedByKey: { in: keys } },
          ],
        },
        select: { workspaceId: true },
      });
      const workspaces = [
        ...new Set([
          opts.workspaceId,
          ...[...memberships, ...projects, ...invitations].map((m) => m.workspaceId),
        ]),
      ];
      const rules = rulesFor(user);
      const counts: EraseCount[] = [];
      for (const rule of rules) {
        const [row] = await tx.$queryRaw<{ count: bigint }[]>(
          Prisma.sql`SELECT count(*) AS count FROM ${ident(rule.table)} WHERE ${rule.where}`,
        );
        counts.push({ table: rule.table, action: rule.action, count: Number(row.count) });
      }
      counts.push({
        table: 'memberships',
        action: 'status: REVOKED, isDefault: false, revokedAt: forward database clock',
        count: memberships.length,
      });
      counts.push({
        table: 'memberships',
        action: 'insert missing tombstones (both identity keys per affected workspace)',
        count: workspaces.length * keys.length - memberships.length,
      });
      counts.push({
        table: 'audit_logs',
        action: 'insert person-erasure-v1 ledger (hashed identity, hold reference, counts)',
        count: 1,
      });
      if (!opts.apply) return { applied: false, counts };
      // Membership locks precede invitations, matching the acceptance path.
      for (const workspaceId of workspaces.sort()) {
        for (const key of keys.sort()) {
          await tx.$executeRaw`INSERT INTO memberships
            ("userKey", "workspaceId", role, status, "isDefault", "revokedAt", "createdAt")
            VALUES (${key}, ${workspaceId}, 'MEMBER', 'REVOKED', false,
              clock_timestamp() AT TIME ZONE 'UTC', CURRENT_TIMESTAMP)
            ON CONFLICT ("userKey", "workspaceId") DO UPDATE SET
              status = 'REVOKED', "isDefault" = false,
              "revokedAt" = GREATEST(memberships."revokedAt", clock_timestamp() AT TIME ZONE 'UTC')`;
        }
      }
      await tx.personalAccessToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      for (const rule of rules) {
        if (rule.write) await tx.$executeRaw(rule.write);
      }
      // Verify every destructive rule inside this transaction. Explicit KEEP
      // rules and membership revocation keys remain by design.
      for (const rule of rules) {
        if (!rule.write) continue;
        const [row] = await tx.$queryRaw<{ count: bigint }[]>(
          Prisma.sql`SELECT count(*) AS count FROM ${ident(rule.table)} WHERE ${rule.remaining ?? rule.where}`,
        );
        if (Number(row.count) !== 0)
          throw new EraseRefusal('Erasure read-back failed; transaction rolled back');
      }
      // This must succeed inside the same transaction, never best-effort audit.
      await tx.auditLog.create({
        data: {
          workspaceId: opts.workspaceId,
          action: 'DELETE',
          resource: 'person-erasure-v1',
          resourceId,
          userId: null,
          details: {
            version: 1,
            holdCheck: opts.holdCheck!.trim(),
            allWorkspaces: !!opts.allWorkspaces,
            counts: counts.map((entry) => ({ ...entry })),
          },
        },
      });
      return { applied: true, counts };
    },
    {
      isolationLevel: opts.apply
        ? Prisma.TransactionIsolationLevel.Serializable
        : Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 60000,
    },
  );
}

export function formatErasure(
  userId: string,
  result: { applied: boolean; counts: EraseCount[]; alreadyErased?: boolean },
): string {
  if (result.alreadyErased)
    return `erase-person user=${shortId(userId)} already erased; no writes.`;
  return [
    `erase-person ${result.applied ? 'APPLY' : 'DRY-RUN'} user=${shortId(userId)}`,
    ...result.counts.map((r) => `${r.table}: ${r.count} | ${r.action}`),
    result.applied
      ? 'Committed.'
      : 'No writes. Use --apply --hold-check <reference|none-found> to erase.',
  ].join('\n');
}
