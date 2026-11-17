/**
 * One-time release step: retire every credential that predates the SSO link
 * on rows that were ALREADY linked before this release.
 *
 * Why: until this release, linking a local row to an IdP subject at sign-in
 * kept the row's local password, and nothing retired the sessions or
 * personal access tokens issued for the row before the link. A row created
 * by a workspace admin for a not-yet-used email, given a password, and then
 * claimed by the real person through SSO (account pre-squatting) therefore
 * still opened for the admin: by password, by any JWT they held (a token
 * without a `ver` claim reads as generation 0, which a never-bumped row
 * accepts) and by any PAT they minted (which may never expire). The new
 * `linkIdentity` cleans all of that at link time, but rows linked BEFORE the
 * deploy never pass through it. This step does the same cleanup for them.
 *
 * Two classes, decided by the row:
 *
 *  (a) `keycloakId` set AND `password` set AND NOT `localLoginAllowed`: the
 *      pre-squat signature, a local password that survived an SSO link.
 *      Clear `password` and `forcePasswordChange`, bump `tokenVersion`
 *      (every locally signed JWT for the row is refused) and revoke every
 *      active personal access token of the row.
 *  (b) every other row with `keycloakId` set (no password, or an
 *      operator-created local account flagged `localLoginAllowed`): bump
 *      `tokenVersion` only. One forced re-login for local JWT sessions; SSO
 *      users sign in again through SSO; PATs are left alone so agent and
 *      integration tokens keep working.
 *
 * Rows without a `keycloakId` are never touched.
 *
 * `scripts/retire-pre-link-credentials.ts` is the CLI around this module
 * (dry run by default, `--apply` to write, `--undo <file>` to restore the
 * PATs an applied run revoked). It is NOT a migration and never runs by
 * itself: Kit runs it per ring at release, right after the migration that
 * adds `tokenVersion` and `localLoginAllowed`. Output is counts only; the
 * ids go to the record file.
 *
 * What `--undo` restores: the PATs this run revoked (matched by id AND the
 * run's revocation stamp, so a token the user revoked themselves since is
 * left revoked). A cleared password is gone (the hash is not recorded) and a
 * generation bump is not reverted (reverting it would re-admit exactly the
 * sessions this step exists to retire).
 */

type NotNull = { not: null };

/** Only the Prisma calls this step makes, so an in-memory double can stand in. */
export interface RetirePrisma {
  user: {
    findMany(args: {
      where: { keycloakId: NotNull; password?: NotNull; localLoginAllowed?: false };
      select: { id: true };
    }): Promise<{ id: string }[]>;
    updateMany(args: {
      where: { id: string; keycloakId: NotNull; password?: NotNull; localLoginAllowed?: false };
      data: {
        password?: null;
        forcePasswordChange?: false;
        tokenVersion: { increment: 1 };
      };
    }): Promise<{ count: number }>;
  };
  personalAccessToken: {
    findMany(args: {
      where:
        { userId: { in: string[] }; revokedAt: null } | { id: { in: string[] }; revokedAt: Date };
      select: { id: true };
    }): Promise<{ id: string }[]>;
    updateMany(args: {
      where: { id: { in: string[] }; revokedAt: null | Date };
      data: { revokedAt: Date | null };
    }): Promise<{ count: number }>;
  };
  /** Interactive transaction: the apply step runs every write in one. */
  $transaction<T>(fn: (tx: RetireTx) => Promise<T>): Promise<T>;
}

/** What runs inside the transaction: the same two delegates, no nesting. */
export type RetireTx = Pick<RetirePrisma, 'user' | 'personalAccessToken'>;

export interface RetirePlan {
  /** Every row with a keycloakId. */
  linkedCount: number;
  /** Class (a): clear the password, bump the generation, revoke the PATs. */
  credentialIds: string[];
  /** Class (b): bump the generation only. */
  sessionIds: string[];
  /** Active PATs on class (a) rows (the ones an apply would revoke). */
  patIds: string[];
}

/** What an apply changed, decided row by row inside the transaction. */
export interface RetireChanges {
  credentialIds: string[];
  sessionIds: string[];
  patIds: string[];
  /** The revocation stamp written to every PAT in `patIds`. */
  revokedAt: Date;
}

/** The record file: what was (or would be) changed, enough to undo the PAT part. */
export interface RetireRecord {
  kind: 'retire-pre-link-credentials';
  version: 1;
  generatedAt: string;
  /**
   * True once the writes are committed and their ids recorded. False for a
   * dry run, and for an applied run that did not finish (the record then
   * holds the PLANNED ids); `--undo` accepts applied records only.
   */
  applied: boolean;
  /** ISO stamp written as `revokedAt` on every PAT in `patIds`; null on a dry run. */
  revokedAt: string | null;
  /** Dry run: the planned ids. Applied: ONLY the ids this run changed. */
  credentialIds: string[];
  sessionIds: string[];
  patIds: string[];
}

export async function planRetirement(prisma: RetirePrisma): Promise<RetirePlan> {
  // Two id-only queries: no password hash is ever read into memory.
  const linked = await prisma.user.findMany({
    where: { keycloakId: { not: null } },
    select: { id: true },
  });
  const credential = await prisma.user.findMany({
    where: { keycloakId: { not: null }, password: { not: null }, localLoginAllowed: false },
    select: { id: true },
  });
  const credentialIds = credential.map((u) => u.id);
  const credentialSet = new Set(credentialIds);
  const sessionIds = linked.map((u) => u.id).filter((id) => !credentialSet.has(id));
  const pats =
    credentialIds.length === 0
      ? []
      : await prisma.personalAccessToken.findMany({
          where: { userId: { in: credentialIds }, revokedAt: null },
          select: { id: true },
        });
  return {
    linkedCount: linked.length,
    credentialIds,
    sessionIds,
    patIds: pats.map((p) => p.id),
  };
}

/**
 * Apply a plan in ONE transaction. Every row is re-checked in its own
 * conditional update, so a row that changed in between (linked, unlinked,
 * password cleared, flagged by the operator) is skipped and not recorded.
 * `onChanged` runs INSIDE the transaction after the writes, before commit:
 * the caller writes the record there, so a record that cannot be written
 * rolls everything back instead of leaving it unrecorded.
 */
export async function applyRetirement(
  prisma: RetirePrisma,
  plan: Pick<RetirePlan, 'credentialIds' | 'sessionIds'>,
  revokedAt: Date,
  onChanged?: (changes: RetireChanges) => void | Promise<void>,
): Promise<RetireChanges> {
  const empty: RetireChanges = { credentialIds: [], sessionIds: [], patIds: [], revokedAt };
  if (plan.credentialIds.length === 0 && plan.sessionIds.length === 0) return empty;
  return prisma.$transaction(async (tx) => {
    const changes: RetireChanges = { ...empty };
    for (const id of plan.credentialIds) {
      const { count } = await tx.user.updateMany({
        where: { id, keycloakId: { not: null }, password: { not: null }, localLoginAllowed: false },
        data: { password: null, forcePasswordChange: false, tokenVersion: { increment: 1 } },
      });
      if (count === 1) changes.credentialIds.push(id);
    }
    if (changes.credentialIds.length > 0) {
      const active = await tx.personalAccessToken.findMany({
        where: { userId: { in: changes.credentialIds }, revokedAt: null },
        select: { id: true },
      });
      const ids = active.map((p) => p.id);
      if (ids.length > 0) {
        await tx.personalAccessToken.updateMany({
          where: { id: { in: ids }, revokedAt: null },
          data: { revokedAt },
        });
        // Exactly the tokens now carrying this run's stamp: what undo may restore.
        const stamped = await tx.personalAccessToken.findMany({
          where: { id: { in: ids }, revokedAt },
          select: { id: true },
        });
        changes.patIds = stamped.map((p) => p.id);
      }
    }
    for (const id of plan.sessionIds) {
      const { count } = await tx.user.updateMany({
        where: { id, keycloakId: { not: null } },
        data: { tokenVersion: { increment: 1 } },
      });
      if (count === 1) changes.sessionIds.push(id);
    }
    await onChanged?.(changes);
    return changes;
  });
}

/**
 * Un-revoke the PATs an applied run revoked: only those still carrying that
 * run's revocation stamp. Returns the count.
 */
export async function undoRetirement(
  prisma: RetirePrisma,
  patIds: string[],
  revokedAt: Date,
): Promise<number> {
  if (patIds.length === 0) return 0;
  const { count } = await prisma.personalAccessToken.updateMany({
    where: { id: { in: patIds }, revokedAt },
    data: { revokedAt: null },
  });
  return count;
}

export function buildRecord(
  applied: boolean,
  ids: Pick<RetireRecord, 'credentialIds' | 'sessionIds' | 'patIds'>,
  revokedAt: Date | null,
  now: Date = new Date(),
): RetireRecord {
  return {
    kind: 'retire-pre-link-credentials',
    version: 1,
    generatedAt: now.toISOString(),
    applied,
    revokedAt: revokedAt ? revokedAt.toISOString() : null,
    credentialIds: [...ids.credentialIds],
    sessionIds: [...ids.sessionIds],
    patIds: [...ids.patIds],
  };
}

/** Parse and validate a record file; throws a plain Error with the reason. */
export function parseRecord(json: string): RetireRecord {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('record file is not valid JSON');
  }
  if (!raw || raw.kind !== 'retire-pre-link-credentials' || raw.version !== 1) {
    throw new Error('record file is not a retire-pre-link-credentials v1 record');
  }
  const idList = (v: unknown) =>
    Array.isArray(v) && v.every((id) => typeof id === 'string' && id.length > 0);
  if (!idList(raw.credentialIds) || !idList(raw.sessionIds) || !idList(raw.patIds)) {
    throw new Error('record file id lists must be lists of non-empty strings');
  }
  if (typeof raw.applied !== 'boolean') {
    throw new Error('record file is missing applied');
  }
  if (
    raw.revokedAt !== null &&
    (typeof raw.revokedAt !== 'string' || isNaN(Date.parse(raw.revokedAt)))
  ) {
    throw new Error('record file revokedAt must be null or an ISO date');
  }
  return raw as RetireRecord;
}

export interface RunOptions {
  /** Write to the database. Default false: dry run. Applies to undo too. */
  apply: boolean;
  /** Path of a record file to restore PATs from; absent -> retire mode. */
  undoFile?: string;
  /** Where the retire-mode record is written. */
  outFile: string;
  now?: () => Date;
  readFile: (path: string) => string;
  /** Checked before the database is read: an existing record file is never overwritten. */
  fileExists: (path: string) => boolean;
  /**
   * Create the record file: exclusive (fails on an existing path), mode 0600,
   * flushed to disk before it returns. Called BEFORE the transaction; if it
   * throws, nothing is changed.
   */
  createRecord: (path: string, content: string) => void;
  /**
   * Rewrite the file `createRecord` made with the final content, flushed to
   * disk before it returns. Called INSIDE the transaction, after the writes;
   * if it throws, everything rolls back.
   */
  finalizeRecord: (path: string, content: string) => void;
  log: (line: string) => void;
}

export interface RunResult {
  mode: 'retire' | 'undo';
  applied: boolean;
  linkedCount?: number;
  /** Planned counts. */
  credentialCount: number;
  sessionCount: number;
  patCount: number;
  /** Changed counts (0 on a dry run). */
  credentialChanged: number;
  sessionChanged: number;
  patChanged: number;
  recordFile?: string;
}

/**
 * The whole CLI flow, with every side effect injected. Prints COUNTS ONLY:
 * no id, email or name ever reaches stdout.
 */
export async function runRetirement(prisma: RetirePrisma, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? (() => new Date());
  const mode = opts.apply ? 'APPLY' : 'DRY RUN';

  if (opts.undoFile) {
    const record = parseRecord(opts.readFile(opts.undoFile));
    if (!record.applied || record.revokedAt === null) {
      throw new Error('record file is from a dry run or an unfinished apply; nothing to undo');
    }
    const stamp = new Date(record.revokedAt);
    opts.log(
      `undo (${mode}): ${record.patIds.length} PAT id(s) in record; passwords and session ` +
        `generations are not restored`,
    );
    const patChanged = opts.apply ? await undoRetirement(prisma, record.patIds, stamp) : 0;
    opts.log(
      opts.apply
        ? `PATs restored: ${patChanged}; skipped (revoked again since, or not by this run): ` +
            `${record.patIds.length - patChanged}`
        : `would restore up to ${record.patIds.length} PAT(s) still carrying this run's ` +
            `revocation stamp; re-run with --apply`,
    );
    return {
      mode: 'undo',
      applied: opts.apply,
      credentialCount: record.credentialIds.length,
      sessionCount: record.sessionIds.length,
      patCount: record.patIds.length,
      credentialChanged: 0,
      sessionChanged: 0,
      patChanged,
    };
  }

  // The record file is the only way back for the PATs, so it must be a fresh
  // file: refuse an existing path before reading, let alone writing, the
  // database.
  if (opts.fileExists(opts.outFile)) {
    throw new Error(`record file already exists: ${opts.outFile}; choose another --out path`);
  }

  const plan = await planRetirement(prisma);
  opts.log(
    `retire (${mode}): SSO-linked rows: ${plan.linkedCount}; with a surviving local password ` +
      `(clear it, retire sessions, revoke PATs): ${plan.credentialIds.length}; ` +
      `sessions only: ${plan.sessionIds.length}; active PATs to revoke: ${plan.patIds.length}`,
  );
  const serialize = (record: RetireRecord) => JSON.stringify(record, null, 2) + '\n';
  // The record exists on disk (exclusive create, mode 0600, fsynced) with the
  // PLANNED ids before any row changes; an EEXIST or any other failure here
  // changes nothing. A dry run stops at this file.
  opts.createRecord(opts.outFile, serialize(buildRecord(false, plan, null, now())));
  // Applied: the ids this run changed are written into the record INSIDE the
  // transaction, before commit, so a record that cannot be finalized rolls
  // the writes back rather than leaving them unrecorded.
  const changes = opts.apply
    ? await applyRetirement(prisma, plan, now(), (changed) =>
        opts.finalizeRecord(
          opts.outFile,
          serialize(buildRecord(true, changed, changed.revokedAt, now())),
        ),
      )
    : { credentialIds: [], sessionIds: [], patIds: [] };
  opts.log(
    opts.apply
      ? `passwords cleared and sessions retired: ${changes.credentialIds.length}; ` +
          `skipped (changed in between): ${plan.credentialIds.length - changes.credentialIds.length}; ` +
          `PATs revoked: ${changes.patIds.length}; sessions retired: ${changes.sessionIds.length}; ` +
          `skipped (no longer linked): ${plan.sessionIds.length - changes.sessionIds.length}; ` +
          `record written to ${opts.outFile} (use --undo <file> to restore the PATs)`
      : `no rows changed; planned ids written to ${opts.outFile}; re-run with --apply to write`,
  );
  return {
    mode: 'retire',
    applied: opts.apply,
    linkedCount: plan.linkedCount,
    credentialCount: plan.credentialIds.length,
    sessionCount: plan.sessionIds.length,
    patCount: plan.patIds.length,
    credentialChanged: changes.credentialIds.length,
    sessionChanged: changes.sessionIds.length,
    patChanged: changes.patIds.length,
    recordFile: opts.outFile,
  };
}
