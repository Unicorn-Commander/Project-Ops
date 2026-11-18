/**
 * One-time release step: retire every local session that predates the SSO
 * link on rows that were ALREADY linked before this release.
 *
 * Why: until this release, linking a local row to an IdP subject at sign-in
 * retired nothing. A locally signed JWT minted for the row before the link
 * (a token without a `ver` claim reads as generation 0, which a never-bumped
 * row accepts) kept opening the account after it. The new `linkIdentity`
 * bumps `tokenVersion` at link time, but rows linked BEFORE the deploy never
 * pass through it. This step does the same bump for them: one forced
 * re-login of every pre-release local session on a linked row.
 *
 * `tokenVersion + 1` on every row whose `keycloakId` is set (plus a re-stamp
 * of the PATs that bump orphaned, in the same transaction; tokens an earlier
 * bump killed stay dead). No password is touched, no personal access token is
 * revoked, and there is nothing to undo (a version bump only logs people out
 * once). The PATs of linked rows are reviewed by hand instead: see
 * docs/ops/retire-pre-link-credentials.md for the read-only query the
 * operator runs after this step.
 *
 * Rows without a `keycloakId` are never touched.
 *
 * `scripts/retire-pre-link-credentials.ts` is the CLI around this module
 * (dry run by default, `--apply` to write). It is NOT a migration and never
 * runs by itself: Kit runs it per ring at release, right after the migration
 * that adds `tokenVersion`. Output is counts only.
 */

type NotNull = { not: null };

/** Only the Prisma calls this step makes, so an in-memory double can stand in. */
export interface RetirePrisma {
  user: RetireTx['user'] & {
    count(args: { where: { keycloakId: NotNull } }): Promise<number>;
  };
  /** The bump and the PAT re-stamp run in ONE transaction. */
  $transaction<T>(fn: (tx: RetireTx) => Promise<T>): Promise<T>;
}

/** The calls made inside the transaction. */
export interface RetireTx {
  user: {
    updateMany(args: {
      where: { keycloakId: NotNull };
      data: { tokenVersion: { increment: 1 } };
    }): Promise<{ count: number }>;
  };
  /** Tagged-template raw statement; used once, to re-stamp PATs after the bump. */
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

const LINKED = { keycloakId: { not: null } } as const;

/** How many rows an apply would bump: every row with a keycloakId. */
export function countLinked(prisma: RetirePrisma): Promise<number> {
  return prisma.user.count({ where: LINKED });
}

/**
 * Bump the session generation of every linked row. A single UPDATE, so it
 * is atomic on its own and needs no interactive transaction; the row set is
 * decided by the database at execution time, not by an earlier read.
 * Returns the number of rows bumped.
 */
export async function applyRetirement(prisma: RetirePrisma): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({
      where: LINKED,
      data: { tokenVersion: { increment: 1 } },
    });
    // PATs carry the owner's tokenVersion from mint time (PO-3) and die when
    // it moves. This step retires sessions only, so re-stamp ONLY the tokens
    // this bump just orphaned (tokenVersion = owner's - 1). Tokens an earlier
    // bump already killed sit lower and must stay dead. Same transaction as
    // the bump, so a failure never leaves the tokens orphaned.
    await tx.$executeRaw`UPDATE "personal_access_tokens" t SET "tokenVersion" = u."tokenVersion" FROM "users" u WHERE u."id" = t."userId" AND u."keycloakId" IS NOT NULL AND t."tokenVersion" = u."tokenVersion" - 1`;
    return count;
  });
}

export interface RunOptions {
  /** Write to the database. Default false: dry run. */
  apply: boolean;
  log: (line: string) => void;
}

export interface RunResult {
  applied: boolean;
  /** Rows with a keycloakId when the run started. */
  linkedCount: number;
  /** Rows bumped (0 on a dry run). */
  bumped: number;
}

/**
 * The whole CLI flow. Prints COUNTS ONLY: no id, email, name or path ever
 * reaches stdout.
 */
export async function runRetirement(prisma: RetirePrisma, opts: RunOptions): Promise<RunResult> {
  const linkedCount = await countLinked(prisma);
  if (!opts.apply) {
    opts.log(
      `retire (DRY RUN): SSO-linked rows whose session generation would be bumped: ` +
        `${linkedCount}; no rows changed; re-run with --apply to write`,
    );
    return { applied: false, linkedCount, bumped: 0 };
  }
  const bumped = await applyRetirement(prisma);
  opts.log(
    `retire (APPLY): SSO-linked rows: ${linkedCount}; session generations bumped: ${bumped}`,
  );
  return { applied: true, linkedCount, bumped };
}
