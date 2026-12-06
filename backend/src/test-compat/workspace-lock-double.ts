/**
 * Unit-test support for the PO-231 workspace lock set (workspace-lock-set.ts).
 *
 * Production runs every fenced operation in a real interactive transaction
 * and locks the planned workspace rows with ONE `SELECT ... FOR UPDATE`.
 * Model-only Prisma doubles have neither, so the fence refuses them. This
 * adds the two pieces a double needs, without touching anything else it
 * mocks: `$transaction(fn)` (when absent) and an answer to the lock
 * statement from `rowsFor(ids)` (default: every planned id is an open row).
 * Real locking behavior is proven against PostgreSQL in
 * tests/integration/auth/sso-workspace-lock-set.integration.test.ts.
 */

export type LockDoubleRow = {
  id: string;
  status?: string;
  slug?: string;
  displayName?: string;
  orgId?: string | null;
};

/** True for the lock-set statement (and only it). */
export function isWorkspaceLockStatement(first: unknown): boolean {
  const text = Array.isArray(first) ? first.join('?') : String((first as any)?.sql ?? first);
  return /FROM\s+workspaces/i.test(text) && /FOR UPDATE/i.test(text);
}

export function withWorkspaceLockDouble<T extends object>(
  prisma: T,
  rowsFor?: (ids: string[]) => LockDoubleRow[] | undefined | Promise<LockDoubleRow[] | undefined>,
): T {
  const target = prisma as any;
  if (typeof target.$transaction !== 'function') {
    target.$transaction = async (fn: (tx: unknown) => unknown) => fn(target);
  }
  const original = target.$queryRaw;
  const isMock = typeof original?.mockImplementation === 'function';
  const fallback = isMock ? original.getMockImplementation?.() : original;
  const answer = async (first: unknown, ...values: unknown[]) => {
    if (isWorkspaceLockStatement(first)) {
      const ids = (values[0] as string[]) ?? [];
      const rows: LockDoubleRow[] =
        (await (rowsFor ?? rowsFromFindUnique(target))(ids)) ?? ids.map((id) => ({ id }));
      return rows
        .filter((row) => ids.includes(row.id))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((row) => ({
          id: row.id,
          status: row.status ?? 'active',
          slug: row.slug ?? `slug-${row.id}`,
          displayName: row.displayName ?? row.id,
          orgId: row.orgId ?? null,
        }));
    }
    return typeof fallback === 'function' ? fallback(first, ...values) : [];
  };
  target.$queryRaw = isMock ? original.mockImplementation(answer) : answer;
  return prisma;
}

/** `rowsFor` over an in-memory workspace list (missing ids are absent). */
export function rowsFromList(list: () => LockDoubleRow[]) {
  return (ids: string[]) => list().filter((w) => ids.includes(w.id));
}

/**
 * Default `rowsFor`: ask the double's own `workspace.findUnique` (its mock
 * IMPLEMENTATION, so no call is recorded and no `...Once` value is consumed).
 * A double with no workspace model treats every planned id as an open row.
 */
export function rowsFromFindUnique(prisma: any) {
  return async (ids: string[]): Promise<LockDoubleRow[] | undefined> => {
    const findUnique = prisma?.workspace?.findUnique;
    if (typeof findUnique !== 'function') return undefined;
    const impl =
      typeof findUnique.getMockImplementation === 'function'
        ? findUnique.getMockImplementation()
        : findUnique;
    if (typeof impl !== 'function') return undefined;
    const rows: LockDoubleRow[] = [];
    for (const id of ids) {
      const row = await impl({ where: { id } });
      if (row) rows.push({ ...row, id });
    }
    return rows;
  };
}
