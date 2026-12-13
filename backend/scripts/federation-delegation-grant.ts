/**
 * DELEG-GRANT-1 C3-4: operator CLI for FederationDelegationGrant — the
 * per-workspace actor grant a federation machine token needs BEFORE it may
 * act on behalf of a member named in X-Uc-Uid (see
 * src/common/workspace/federation-delegation.ts). There is deliberately NO
 * HTTP admin route for this: grants are minted by an operator with the
 * admin DATABASE_URL only.
 *
 *   npx ts-node scripts/federation-delegation-grant.ts add \
 *     --workspace <workspaceId> --actor customer-ops [--delegate <uc-uid>] \
 *     --by "<operator email/keycloakId/username>"
 *   npx ts-node scripts/federation-delegation-grant.ts revoke \
 *     --workspace <workspaceId> --actor customer-ops [--delegate <uc-uid>]
 *   npx ts-node scripts/federation-delegation-grant.ts list [--workspace <id>]
 *
 * add WITHOUT --delegate creates a WORKSPACE-WIDE grant: per C3-1 only a
 * workspace OWNER or ADMIN may do that, so --by must resolve (keycloakId,
 * email or username) to a user holding an ACTIVE OWNER/ADMIN membership in
 * that workspace, or the add is refused. add WITH --delegate names exactly
 * one member (a UC uid == User.keycloakId); --by is still required and
 * recorded. A workspace-wide delegate can only be revoked by revoking all
 * grants for (workspace, actor): omit --delegate.
 *
 * revoke stamps revokedAt; grant rows are never deleted (audit trail).
 * Reads DATABASE_URL (the admin/BYPASSRLS URL — the table has no RLS but
 * the app role's write path is the resolver only).
 */
import { PrismaClient, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { randomUUID } from 'crypto';

const USAGE = `usage: federation-delegation-grant.ts <add|revoke|list> [flags]
  add     --workspace <id> --actor <client_id> [--delegate <uc-uid>] --by "<who>"
  revoke  --workspace <id> --actor <client_id> [--delegate <uc-uid>]
  list    [--workspace <id>]`;

interface Args {
  command: 'add' | 'revoke' | 'list';
  workspace?: string;
  actor?: string;
  delegate?: string;
  by?: string;
}

function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  if (command !== 'add' && command !== 'revoke' && command !== 'list') {
    throw new Error(`unknown command: ${command ?? '(none)'}\n${USAGE}`);
  }
  const args: Args = { command };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = rest[++i];
    if (!value) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag === '--workspace') args.workspace = value.trim();
    else if (flag === '--actor') args.actor = value.trim();
    else if (flag === '--delegate') args.delegate = value.trim();
    else if (flag === '--by') args.by = value.trim();
    else throw new Error(`unknown flag: ${flag}\n${USAGE}`);
  }
  if (command !== 'list' && !args.workspace) throw new Error(`--workspace is required\n${USAGE}`);
  if (command !== 'list' && !args.actor) throw new Error(`--actor is required\n${USAGE}`);
  if (command === 'add' && !args.by) {
    throw new Error(`--by "<who>" is required for add (audit trail)\n${USAGE}`);
  }
  for (const v of [args.workspace, args.actor, args.delegate, args.by]) {
    if (v !== undefined && v === '') throw new Error(`empty flag value\n${USAGE}`);
  }
  return args;
}

async function requireWorkspace(prisma: PrismaClient, workspaceId: string): Promise<void> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
  if (!ws) throw new Error(`unknown workspace: ${workspaceId}`);
}

async function runAdd(prisma: PrismaClient, args: Args): Promise<void> {
  await requireWorkspace(prisma, args.workspace!);
  const existing = await prisma.federationDelegationGrant.findMany({
    where: { workspaceId: args.workspace, actorClientId: args.actor, revokedAt: null },
  });
  if (existing.some((g) => g.delegateUcUid === (args.delegate ?? null))) {
    throw new Error('an identical ACTIVE grant already exists');
  }
  let createdBy = args.by!;
  if (!args.delegate) {
    // C3-1: a workspace-wide grant may only be created by an OWNER/ADMIN of
    // that workspace. Resolve the operator and check their membership.
    const operator = await prisma.user.findFirst({
      where: {
        OR: [{ keycloakId: createdBy }, { email: createdBy }, { username: createdBy }],
      },
    });
    if (!operator || !operator.isActive) {
      throw new Error(
        `--by '${createdBy}' is not an active user; a workspace-wide grant needs ` +
          'the keycloakId/email/username of an OWNER/ADMIN of the workspace',
      );
    }
    const membership = await prisma.membership.findFirst({
      where: {
        userKey: operator.keycloakId ?? operator.id,
        workspaceId: args.workspace,
        status: MembershipStatus.ACTIVE,
        role: { in: [WorkspaceRole.OWNER, WorkspaceRole.ADMIN] },
      },
    });
    if (!membership) {
      throw new Error(
        `--by '${createdBy}' is not an active OWNER/ADMIN of workspace ${args.workspace}`,
      );
    }
    createdBy = operator.keycloakId ?? operator.id;
  } else {
    const delegate = await prisma.user.findFirst({
      where: { keycloakId: args.delegate, isActive: true },
    });
    if (!delegate) {
      console.error(`note: no active user with keycloakId '${args.delegate}' yet`);
    }
  }
  const grant = await prisma.federationDelegationGrant.create({
    data: {
      id: randomUUID(),
      workspaceId: args.workspace!,
      actorClientId: args.actor!,
      delegateUcUid: args.delegate ?? null,
      createdBy,
    },
  });
  console.log(
    `added grant ${grant.id} workspace=${grant.workspaceId} actor=${grant.actorClientId} ` +
      `delegate=${grant.delegateUcUid ?? '(workspace-wide)'} by=${grant.createdBy}`,
  );
}

async function runRevoke(prisma: PrismaClient, args: Args): Promise<void> {
  await requireWorkspace(prisma, args.workspace!);
  const result = await prisma.federationDelegationGrant.updateMany({
    where: {
      workspaceId: args.workspace,
      actorClientId: args.actor,
      revokedAt: null,
      ...(args.delegate ? { delegateUcUid: args.delegate } : {}),
    },
    data: { revokedAt: new Date() },
  });
  console.log(
    `revoked ${result.count} grant(s) workspace=${args.workspace} actor=${args.actor}` +
      (args.delegate ? ` delegate=${args.delegate}` : ' (all)'),
  );
}

async function runList(prisma: PrismaClient, args: Args): Promise<void> {
  const grants = await prisma.federationDelegationGrant.findMany({
    where: args.workspace ? { workspaceId: args.workspace } : {},
    orderBy: [{ workspaceId: 'asc' }, { actorClientId: 'asc' }, { createdAt: 'asc' }],
  });
  for (const g of grants) {
    console.log(
      `${g.id} workspace=${g.workspaceId} actor=${g.actorClientId} ` +
        `delegate=${g.delegateUcUid ?? '(workspace-wide)'} createdBy=${g.createdBy} ` +
        `createdAt=${g.createdAt.toISOString()} ` +
        `${g.revokedAt ? `REVOKED=${g.revokedAt.toISOString()}` : 'ACTIVE'}`,
    );
  }
  console.log(`${grants.length} grant(s)`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    if (args.command === 'add') await runAdd(prisma, args);
    else if (args.command === 'revoke') await runRevoke(prisma, args);
    else await runList(prisma, args);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: Error) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  });
}
