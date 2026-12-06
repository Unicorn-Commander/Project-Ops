import { ConflictException, ForbiddenException } from '@nestjs/common';
import { MembershipStatus, Prisma } from '@prisma/client';
import { workspaceUnavailableProblem } from '../http/problem-document';

/**
 * PO-231: the ONE way a sign-in, bootstrap, re-key, entitlement, session or
 * invitation-accept operation fences the workspace rows it decides on.
 *
 * Protocol, per attempt, inside the caller's single transaction:
 *
 *   1. `plan(tx)` reads (no locks) and names EVERY workspace id the operation
 *      will read-to-decide or write.
 *   2. All of them are locked by ONE statement, `SELECT ... WHERE id = ANY(..)
 *      ORDER BY id FOR UPDATE`: one fixed order (primary key), plain blocking
 *      FOR UPDATE (no SKIP LOCKED, no NOWAIT). A lifecycle write (UPDATE of
 *      `status`) takes a row lock that conflicts with it, so a suspend either
 *      commits before this statement (and is read here) or waits for this
 *      transaction to end.
 *   3. `act(tx, locks)` decides ONLY from `locks`. Asking `locks` about an id
 *      the plan did not name throws `WorkspaceLockSetChanged`; the transaction
 *      rolls back and the next attempt plans again with that id added. No
 *      operation ever locks a second batch.
 *
 * A planned id with no row is ABSENT: neither open nor locked, never a
 * membership or entitlement target (`requireOpen` refuses it); only a
 * session-only fallback may be absent (`requireSessionTarget`). An
 * operation that creates the row does so with a plain INSERT on the primary
 * key / slug unique index: a concurrent
 * creator either commits first (the INSERT fails with P2002, the transaction
 * rolls back, and the next attempt locks and reads the row) or waits for this
 * transaction. That unique index is the lock a concurrent creator (and so any
 * later suspend of that row) has to take.
 *
 * Refusal is the default: any error inside an attempt aborts the transaction
 * (nothing is caught and continued inside it). Only the two restart signals
 * above are retried, a bounded number of times, from a NEW transaction. The
 * second is narrow (r2 MINOR-3): a P2002 restarts only when it names one of
 * the create-race keys (`WORKSPACE_CREATE_RACES`, plus the keys an operation
 * declares for the rows it inserts); any other unique violation is a real
 * conflict and surfaces as itself on the first attempt.
 */

export type LockedWorkspaceRow = {
  id: string;
  status: string;
  slug: string;
  displayName: string;
  orgId: string | null;
};

export type WorkspaceLockState = 'open' | 'locked' | 'absent';

/** Restart signal: the operation needs a workspace row its plan did not lock. */
export class WorkspaceLockSetChanged extends Error {
  constructor(readonly workspaceIds: readonly string[]) {
    super(`workspace lock set changed: ${workspaceIds.join(',')}`);
    this.name = 'WorkspaceLockSetChanged';
  }
}

/** The membership facts a lifecycle veto is decided on. */
export type MembershipVetoRow = { workspaceId: string; status: MembershipStatus };

/**
 * PO-231 r2: may this membership row refuse an operation because its
 * workspace is locked? Every status but REVOKED vetoes (fail closed for any
 * status added later):
 *
 *  - ACTIVE grants access.
 *  - SUSPENDED is a paused grant: the row keeps its role and an owner
 *    resumes it in place (`setMemberPaused`), with no new add or invitation.
 *  - REVOKED is a removal tombstone. It grants nothing; only an explicit add
 *    or a newer invitation brings the person back, and each of those is its
 *    own fenced operation on that workspace. It never vetoes.
 */
export function membershipCanVeto(membership: Pick<MembershipVetoRow, 'status'>): boolean {
  return membership.status !== MembershipStatus.REVOKED;
}

/** Refusal for a planned workspace that has no row (never treated as open). */
export function workspaceAbsentRefusal(workspaceId: string): ForbiddenException {
  return new ForbiddenException(`Workspace ${workspaceId} is not available.`);
}

/** The rows one attempt holds FOR UPDATE, and the only source of lifecycle decisions. */
export class WorkspaceLocks {
  private readonly planned: ReadonlySet<string>;
  private readonly rows: ReadonlyMap<string, LockedWorkspaceRow>;

  constructor(planned: Iterable<string>, rows: Iterable<LockedWorkspaceRow>) {
    this.planned = new Set(planned);
    this.rows = new Map([...rows].map((row) => [row.id, row]));
  }

  /** Every planned id, sorted (what was asked of the lock statement). */
  get plannedIds(): string[] {
    return [...this.planned].sort();
  }

  /** True when `workspaceId` was part of the locked batch. */
  covers(workspaceId: string): boolean {
    return this.planned.has(workspaceId);
  }

  /** Restart unless every id was planned. */
  requireCovered(workspaceIds: Iterable<string>): void {
    const missing = [...new Set(workspaceIds)].filter((id) => !this.planned.has(id));
    if (missing.length > 0) throw new WorkspaceLockSetChanged(missing);
  }

  /** The locked row, or null when it is absent. Restarts for an unplanned id. */
  row(workspaceId: string): LockedWorkspaceRow | null {
    this.requireCovered([workspaceId]);
    return this.rows.get(workspaceId) ?? null;
  }

  state(workspaceId: string): WorkspaceLockState {
    const row = this.row(workspaceId);
    if (!row) return 'absent';
    return row.status === 'active' ? 'open' : 'locked';
  }

  /**
   * Record a row THIS transaction just inserted. Nobody else can see or lock
   * it before commit (a concurrent creator waits on its unique key), so it is
   * held exactly like a locked row and may be decided on.
   */
  adoptCreated(row: LockedWorkspaceRow): void {
    (this.planned as Set<string>).add(row.id);
    (this.rows as Map<string, LockedWorkspaceRow>).set(row.id, row);
  }

  /**
   * A SESSION-only target (no row is written there: the bootstrap fallback
   * of a user with no membership). Locked refuses with the lifecycle
   * problem. Absent is the unconfigured default workspace and is admitted,
   * exactly as request-time resolution treats it; it is never a membership
   * target (`requireOpen`). A row created later is fenced per request.
   */
  requireSessionTarget(workspaceId: string): void {
    const row = this.row(workspaceId);
    if (row && row.status !== 'active') throw workspaceUnavailableProblem(workspaceId, row.status);
  }

  /**
   * The locked row of an OPEN workspace. Locked: the lifecycle problem
   * document (403 workspace_suspended / workspace_archived). Absent: 403.
   */
  requireOpen(workspaceId: string): LockedWorkspaceRow {
    const row = this.row(workspaceId);
    if (!row) throw workspaceAbsentRefusal(workspaceId);
    if (row.status !== 'active') throw workspaceUnavailableProblem(workspaceId, row.status);
    return row;
  }

  /**
   * PO-231 r2: the ONE check for an operation that writes a set of a user's
   * membership rows (the SSO re-key), fed rows read AFTER the locks. Every
   * row's workspace must be in the locked batch, tombstones included (the
   * row is written either way: restart otherwise). Only a row that can veto
   * (`membershipCanVeto`: not REVOKED) needs its workspace open.
   */
  requireMembershipsOpen(memberships: Iterable<MembershipVetoRow>): void {
    const rows = [...memberships];
    this.requireCovered(rows.map((m) => m.workspaceId));
    for (const m of rows) if (membershipCanVeto(m)) this.requireOpen(m.workspaceId);
  }
}

/**
 * A unique key whose violation (Prisma P2002, `meta.modelName` and
 * `meta.target`) means a concurrent creator of the SAME row committed first,
 * so the next attempt will find and lock it instead of inserting.
 */
export type CreateRaceKey = { model: Prisma.ModelName; fields: readonly string[] };

/**
 * The create races of the rows the lock-set operations insert:
 *
 *  - Workspace (id), (slug): the entitled workspace INSERT on the org id or
 *    its deterministic slug (`ensureEntitledWorkspaceLocked`).
 *  - Membership (userKey, workspaceId): the entitlement and bootstrap
 *    upserts, client signup's upsert, and the re-key moving a row onto the
 *    new key while a row is inserted there.
 *
 * Not here: Workspace (orgId), never written by these operations; User keys,
 * declared only by the SSO first login, whose restart re-reads the user by
 * subject and email (client signup's email collision is a real conflict).
 */
export const WORKSPACE_CREATE_RACES: readonly CreateRaceKey[] = [
  { model: Prisma.ModelName.Workspace, fields: ['id'] },
  { model: Prisma.ModelName.Workspace, fields: ['slug'] },
  { model: Prisma.ModelName.Membership, fields: ['userKey', 'workspaceId'] },
];

/** Upper bound on plan/lock/act attempts before the operation is refused. */
export const WORKSPACE_LOCK_MAX_ATTEMPTS = 4;

type TransactionRunner = <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>) => Promise<R>;

export interface WorkspaceLockOperation<T> {
  /** Read-only: every workspace id the operation will decide on or write. */
  plan: (tx: Prisma.TransactionClient) => Promise<Iterable<string | null | undefined>>;
  /** Decide from `locks` and write, on the same transaction client. */
  act: (tx: Prisma.TransactionClient, locks: WorkspaceLocks) => Promise<T>;
  /** Opens ONE transaction per attempt (default: the caller's `$transaction`). */
  transaction: TransactionRunner;
  maxAttempts?: number;
  /** Create-race keys of rows THIS operation inserts, beyond `WORKSPACE_CREATE_RACES`. */
  createRaces?: readonly CreateRaceKey[];
}

/**
 * A Prisma unique violation on one of `keys`: a concurrent creator of the
 * same row committed first. Matched on the model and the exact column set;
 * a P2002 without both (an unknown shape) is not a create race and surfaces.
 */
export function isCreateRace(err: unknown, keys: readonly CreateRaceKey[]): boolean {
  if (!err || typeof err !== 'object' || (err as { code?: unknown }).code !== 'P2002') {
    return false;
  }
  const meta = (err as { meta?: { modelName?: unknown; target?: unknown } }).meta;
  if (typeof meta?.modelName !== 'string' || !Array.isArray(meta.target)) return false;
  const target = meta.target.map(String).sort().join(',');
  return keys.some(
    (key) => key.model === meta.modelName && [...key.fields].sort().join(',') === target,
  );
}

/** Lock every planned workspace row in ONE statement, in primary-key order. */
async function lockWorkspaceRows(
  tx: Prisma.TransactionClient,
  workspaceIds: readonly string[],
): Promise<WorkspaceLocks> {
  if (workspaceIds.length === 0) return new WorkspaceLocks([], []);
  const rows = await tx.$queryRaw<LockedWorkspaceRow[]>`
    SELECT id, status, slug, "displayName", "orgId"
    FROM workspaces
    WHERE id = ANY(${workspaceIds}::text[])
    ORDER BY id
    FOR UPDATE`;
  return new WorkspaceLocks(workspaceIds, rows);
}

/**
 * Run `act` with every workspace row named by `plan` locked FOR UPDATE in one
 * ordered statement, restarting from a new transaction (bounded) when the
 * operation discovers a row it did not plan or loses a create race.
 */
export async function withWorkspaceLocks<T>(op: WorkspaceLockOperation<T>): Promise<T> {
  const maxAttempts = op.maxAttempts ?? WORKSPACE_LOCK_MAX_ATTEMPTS;
  const createRaces = [...WORKSPACE_CREATE_RACES, ...(op.createRaces ?? [])];
  const learned = new Set<string>();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await op.transaction(async (tx) => {
        const planned = new Set(learned);
        for (const id of await op.plan(tx)) {
          if (typeof id === 'string' && id.trim()) planned.add(id.trim());
        }
        const locks = await lockWorkspaceRows(tx, [...planned].sort());
        return op.act(tx, locks);
      });
    } catch (err) {
      const restart = err instanceof WorkspaceLockSetChanged || isCreateRace(err, createRaces);
      if (!restart) throw err;
      if (attempt >= maxAttempts) {
        throw new ConflictException('Workspace state changed during sign-in; please try again.');
      }
      if (err instanceof WorkspaceLockSetChanged) {
        for (const id of err.workspaceIds) learned.add(id);
      }
    }
  }
}
