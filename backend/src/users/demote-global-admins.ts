import { MembershipStatus, UserRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';

/**
 * One-time, reversible data step: demote to STAFF every GLOBAL `UserRole.ADMIN`
 * who is not a member of the instance-operator workspace.
 *
 * Why: until the entitlements fix (auth/entitlements.client.ts) every
 * Ops-Center org OWNER was minted a global ADMIN at JIT sign-in, so every
 * paying customer is a global ADMIN today. Their authority now comes from the
 * OWNER membership of their own workspace (common/workspace/effective-role.ts);
 * the stale global ADMIN is what this step removes. Operator-workspace admins
 * (any non-REVOKED membership in DEFAULT_WORKSPACE_ID) keep global ADMIN.
 *
 * This module is the testable core; `scripts/demote-global-admins.ts` is the
 * CLI around it (dry-run by default, `--apply` to write, `--undo <file>` to
 * restore). It is NOT a migration and never runs by itself: Kit runs it per
 * ring at release. Output is counts only; the ids go to the record file.
 */

export type DemotionUser = { id: string; keycloakId: string | null };

/** Only the Prisma calls this step makes, so an in-memory double can stand in. */
export interface DemotionPrisma {
  user: {
    findMany(args: {
      where: { role: UserRole };
      select: { id: true; keycloakId: true };
    }): Promise<DemotionUser[]>;
    updateMany(args: {
      where: { id: { in: string[] }; role: UserRole };
      data: { role: UserRole };
    }): Promise<{ count: number }>;
  };
  membership: {
    findMany(args: {
      where: {
        workspaceId: string;
        userKey: { in: string[] };
        status: { not: MembershipStatus };
      };
      select: { userKey: true };
    }): Promise<{ userKey: string }[]>;
  };
}

export interface DemotionPlan {
  operatorWorkspaceId: string;
  /** Every global ADMIN row. */
  adminCount: number;
  /** Of those, members (non-REVOKED) of the operator workspace: kept. */
  operatorCount: number;
  /** The ids to demote (never printed, written to the record file). */
  demoteIds: string[];
}

/** The record file: what was (or would be) changed, enough to undo it. */
export interface DemotionRecord {
  kind: 'demote-global-admins';
  version: 1;
  generatedAt: string;
  operatorWorkspaceId: string;
  /** False for a dry run; `--undo` accepts applied records only. */
  applied: boolean;
  previousRole: 'ADMIN';
  newRole: 'STAFF';
  ids: string[];
}

export async function planDemotion(
  prisma: DemotionPrisma,
  operatorWorkspaceId: string,
): Promise<DemotionPlan> {
  const admins = await prisma.user.findMany({
    where: { role: UserRole.ADMIN },
    select: { id: true, keycloakId: true },
  });
  const keyOf = (u: DemotionUser) => MembershipService.membershipKey(u);
  const keys = admins.map(keyOf);
  const operatorRows =
    keys.length === 0
      ? []
      : await prisma.membership.findMany({
          where: {
            workspaceId: operatorWorkspaceId,
            userKey: { in: keys },
            // A SUSPENDED operator is still an operator; only REVOKED is gone.
            status: { not: MembershipStatus.REVOKED },
          },
          select: { userKey: true },
        });
  const operatorKeys = new Set(operatorRows.map((r) => r.userKey));
  const demoteIds = admins.filter((u) => !operatorKeys.has(keyOf(u))).map((u) => u.id);
  return {
    operatorWorkspaceId,
    adminCount: admins.length,
    operatorCount: admins.length - demoteIds.length,
    demoteIds,
  };
}

/** ADMIN -> STAFF for `ids`; a row that is no longer ADMIN is left alone. Returns the count. */
export async function applyDemotion(prisma: DemotionPrisma, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { count } = await prisma.user.updateMany({
    where: { id: { in: ids }, role: UserRole.ADMIN },
    data: { role: UserRole.STAFF },
  });
  return count;
}

/**
 * STAFF -> ADMIN for `ids`; a row that was changed to something else since
 * (MANAGER, CLIENT, or already ADMIN) is left alone. Returns the count.
 */
export async function undoDemotion(prisma: DemotionPrisma, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { count } = await prisma.user.updateMany({
    where: { id: { in: ids }, role: UserRole.STAFF },
    data: { role: UserRole.ADMIN },
  });
  return count;
}

export function buildRecord(
  plan: DemotionPlan,
  applied: boolean,
  now: Date = new Date(),
): DemotionRecord {
  return {
    kind: 'demote-global-admins',
    version: 1,
    generatedAt: now.toISOString(),
    operatorWorkspaceId: plan.operatorWorkspaceId,
    applied,
    previousRole: 'ADMIN',
    newRole: 'STAFF',
    ids: [...plan.demoteIds],
  };
}

/** Parse and validate a record file; throws a plain Error with the reason. */
export function parseRecord(json: string): DemotionRecord {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('record file is not valid JSON');
  }
  if (!raw || raw.kind !== 'demote-global-admins' || raw.version !== 1) {
    throw new Error('record file is not a demote-global-admins v1 record');
  }
  if (!Array.isArray(raw.ids) || raw.ids.some((id: unknown) => typeof id !== 'string' || !id)) {
    throw new Error('record file ids must be a list of non-empty strings');
  }
  if (typeof raw.operatorWorkspaceId !== 'string' || typeof raw.applied !== 'boolean') {
    throw new Error('record file is missing operatorWorkspaceId or applied');
  }
  return raw as DemotionRecord;
}

export interface RunOptions {
  operatorWorkspaceId: string;
  /** Write to the database. Default false: dry run. Applies to undo too. */
  apply: boolean;
  /** Path of a record file to restore from; absent -> demote mode. */
  undoFile?: string;
  /** Where the demote-mode record is written. */
  outFile: string;
  now?: () => Date;
  readFile: (path: string) => string;
  writeFile: (path: string, content: string) => void;
  log: (line: string) => void;
}

export interface RunResult {
  mode: 'demote' | 'undo';
  applied: boolean;
  adminCount?: number;
  operatorCount?: number;
  candidateCount: number;
  changedCount: number;
  recordFile?: string;
}

/**
 * The whole CLI flow, with every side effect injected. Prints COUNTS ONLY:
 * no id, email or name ever reaches stdout.
 */
export async function runDemotion(prisma: DemotionPrisma, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? (() => new Date());
  const mode = opts.apply ? 'APPLY' : 'DRY RUN';

  if (opts.undoFile) {
    const record = parseRecord(opts.readFile(opts.undoFile));
    if (!record.applied) {
      throw new Error('record file is from a dry run; nothing to undo');
    }
    if (record.operatorWorkspaceId !== opts.operatorWorkspaceId) {
      throw new Error('record file was produced for a different operator workspace');
    }
    opts.log(`undo (${mode}): ${record.ids.length} id(s) in record`);
    const changedCount = opts.apply ? await undoDemotion(prisma, record.ids) : 0;
    opts.log(
      opts.apply
        ? `restored to ADMIN: ${changedCount}; skipped (no longer STAFF): ${record.ids.length - changedCount}`
        : `would restore to ADMIN: up to ${record.ids.length} (rows still STAFF); re-run with --apply`,
    );
    return {
      mode: 'undo',
      applied: opts.apply,
      candidateCount: record.ids.length,
      changedCount,
    };
  }

  const plan = await planDemotion(prisma, opts.operatorWorkspaceId);
  opts.log(
    `demote (${mode}): global ADMIN rows: ${plan.adminCount}; operator-workspace members kept: ` +
      `${plan.operatorCount}; to demote to STAFF: ${plan.demoteIds.length}`,
  );
  const changedCount = opts.apply ? await applyDemotion(prisma, plan.demoteIds) : 0;
  const record = buildRecord(plan, opts.apply, now());
  opts.writeFile(opts.outFile, JSON.stringify(record, null, 2) + '\n');
  opts.log(
    opts.apply
      ? `demoted: ${changedCount}; record written to ${opts.outFile} (use --undo <file> to restore)`
      : `no rows changed; planned ids written to ${opts.outFile}; re-run with --apply to write`,
  );
  return {
    mode: 'demote',
    applied: opts.apply,
    adminCount: plan.adminCount,
    operatorCount: plan.operatorCount,
    candidateCount: plan.demoteIds.length,
    changedCount,
    recordFile: opts.outFile,
  };
}
