import { requestContext } from '../auth/web-app-session';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CONTACT_READ_SCALAR_SELECT } from '../common/contacts/contact-read-select';
import { OrganizationsService } from './organizations.service';

/**
 * Unit tests for the org hierarchy traversal after the N+1 fix.
 *
 * The four hierarchy helpers (getChildrenRecursive / getDescendantIds /
 * getAncestorIds / getOrganizationTreeIds) used to issue one query per tree
 * level. They now each resolve the tree in a SINGLE `WITH RECURSIVE` query run
 * through the workspace `tx` (so it shares the RLS GUC). These tests assert:
 *   1. the public return SHAPES are preserved (nested tree + `_count`, id lists);
 *   2. the work is done in a bounded number of raw queries (no per-level N+1);
 *   3. the raw query executes on the SAME `tx` the ORM uses (tenancy stays in
 *      the workspace transaction).
 *
 * `$queryRaw` is mocked to return flat CTE-shaped rows; the assembly logic
 * (buildTree) and the helper composition are what's under test.
 */

type RawRow = Record<string, any>;

function makeService(queryRawImpl: (sql: any) => Promise<any[]>) {
  // The single fake tx stands in for the workspace transaction client. Capturing
  // it lets us assert the raw query ran on THIS object (i.e. inside the RLS tx),
  // never on a bare prisma client.
  const tx = {
    $queryRaw: jest.fn(async (sql: any) => queryRawImpl(sql)),
    organization: {
      findUnique: jest.fn(),
    },
  };

  const workspaceContext = {
    // Mirrors the real runForUser contract: resolve + run fn against the tx.
    runForUser: jest.fn(async (_user: any, fn: (t: any) => any) => fn(tx)),
  };

  const prisma = {} as any;
  const svc = new OrganizationsService(prisma as any, workspaceContext as any);
  return { svc, tx, workspaceContext, findUnique: tx.organization.findUnique };
}

const orgRow = (over: Partial<RawRow>): RawRow => ({
  id: 'x',
  workspaceId: 'ws1',
  name: 'Org',
  type: 'AGENCY',
  parentOrgId: null,
  isActive: true,
  childOrgsCount: 0,
  contactsCount: 0,
  projectsCount: 0,
  depth: 1,
  ...over,
});

const user = { id: 'u1', email: 'a@x.co', keycloakId: 'kc1' } as any;

describe('OrganizationsService — hierarchy (N+1 fix)', () => {
  describe('getHierarchy', () => {
    it('builds the nested children tree from a single recursive query', async () => {
      // Root (id=root) is loaded via findUnique; the subtree CTE returns its
      // descendants flat: root has child A; A has grandchild B.
      const rows: RawRow[] = [
        orgRow({
          id: 'A',
          parentOrgId: 'root',
          name: 'A',
          depth: 1,
          childOrgsCount: 1,
          contactsCount: 2,
        }),
        orgRow({ id: 'B', parentOrgId: 'A', name: 'B', depth: 2, projectsCount: 5 }),
      ];

      const { svc, tx } = makeService(async () => rows);
      tx.organization.findUnique.mockResolvedValue({ id: 'root', name: 'Root', childOrgs: [] });

      const result = await svc.getHierarchy('ws1', user, 'root');

      // top-level org detail preserved + hierarchy attached
      expect(result.id).toBe('root');
      expect(Array.isArray(result.hierarchy)).toBe(true);
      expect(result.hierarchy).toHaveLength(1);

      const a = result.hierarchy[0];
      expect(a.id).toBe('A');
      // _count folded from the *Count aliases; helper columns stripped
      expect(a._count).toEqual({ childOrgs: 1, contacts: 2, projects: 0 });
      expect(a).not.toHaveProperty('depth');
      expect(a).not.toHaveProperty('childOrgsCount');

      // nested grandchild
      expect(a.children).toHaveLength(1);
      expect(a.children[0].id).toBe('B');
      expect(a.children[0]._count).toEqual({ childOrgs: 0, contacts: 0, projects: 5 });
      expect(a.children[0].children).toEqual([]);

      // N+1 GUARD: the whole subtree came from ONE raw query (was one per level).
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('returns an empty hierarchy when the org has no children', async () => {
      const { svc, tx } = makeService(async () => []);
      tx.organization.findUnique.mockResolvedValue({ id: 'root', name: 'Root', childOrgs: [] });

      const result = await svc.getHierarchy('ws1', user, 'root');
      expect(result.hierarchy).toEqual([]);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('runs the recursive query on the workspace tx (RLS-scoped), not a bare client', async () => {
      const { svc, tx, workspaceContext } = makeService(async () => []);
      tx.organization.findUnique.mockResolvedValue({ id: 'root', childOrgs: [] });

      await svc.getHierarchy('ws1', user, 'root');

      // The body ran via runForUser (the GUC chokepoint) and the raw query was
      // issued on the tx handed to that callback.
      expect(workspaceContext.runForUser).toHaveBeenCalled();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe('getProjects(includeChildren) — getDescendantIds', () => {
    it('queries projects for the descendant set via one descendant query', async () => {
      // Descendant CTE returns ids B, C (root excluded — see note below).
      const descendantRows = [{ id: 'B' }, { id: 'C' }];
      const projectRows = [{ id: 'p1' }];

      const tx = {
        $queryRaw: jest.fn(async () => descendantRows),
        project: { findMany: jest.fn(async () => projectRows) },
        organization: { findUnique: jest.fn().mockResolvedValue({ id: 'root' }) },
      };
      const workspaceContext = {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
      };
      const svc = new OrganizationsService({} as any, workspaceContext as any);

      const result = await svc.getProjects('ws1', user, 'root', true);

      expect(result).toEqual([expect.objectContaining({ id: 'p1' })]);
      // exactly one descendant query (no per-level N+1)
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      // FIXED (Push B): includeChildren now returns the org's OWN projects PLUS
      // its descendants' — `id` is unioned with the (root-excluding) descendant
      // set, so the parent org's own projects are no longer dropped.
      const findManyCalls = tx.project.findMany.mock.calls as any[];
      expect(findManyCalls[0][0].where.organizationId.in).toEqual(['root', 'B', 'C']);
    });

    it('does not run the descendant query when includeChildren is false', async () => {
      const tx = {
        $queryRaw: jest.fn(),
        project: { findMany: jest.fn(async () => []) },
        organization: { findUnique: jest.fn().mockResolvedValue({ id: 'root' }) },
      };
      const workspaceContext = {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
      };
      const svc = new OrganizationsService({} as any, workspaceContext as any);

      await svc.getProjects('ws1', user, 'root', false);

      expect(tx.$queryRaw).not.toHaveBeenCalled();
      const findManyCalls = tx.project.findMany.mock.calls as any[];
      expect(findManyCalls[0][0].where.organizationId.in).toEqual(['root']);
    });
  });

  describe('getContacts (PO153-R2-3)', () => {
    it('never returns the invitation token on GET /organizations/:id/contacts', async () => {
      const contactRow = {
        id: 'c1',
        firstName: 'Ada',
        lastName: 'Example',
        email: 'ada@example.com',
        invitationToken: 'live-secret-token',
        user: null,
      };
      // Emulate Prisma: the nested `contacts` rows only carry the fields named
      // in `include.contacts.select` (a bare row would make the test vacuous).
      const projectContact = (select: Record<string, unknown>) => {
        const contact: RawRow = {};
        for (const [key, val] of Object.entries(select)) {
          contact[key] = val === true ? contactRow[key] : null;
        }
        return contact;
      };
      const findUnique = jest.fn(
        async (args: { include?: { contacts?: { select?: Record<string, unknown> } } }) => {
          const select = args.include?.contacts?.select ?? {};
          return { id: 'org-1', name: 'Org', contacts: [projectContact(select)] };
        },
      );
      const tx = { organization: { findUnique } };
      const workspaceContext = {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
      };
      const svc = new OrganizationsService({} as any, workspaceContext as any);

      const result = await svc.getContacts('ws1', user, 'org-1');

      const contactsArgs = (findUnique.mock.calls as any[])[0][0].include.contacts;
      expect(contactsArgs.select).not.toHaveProperty('invitationToken');
      expect(contactsArgs).not.toHaveProperty('include');
      expect(result[0]).toMatchObject({ id: 'c1', email: 'ada@example.com' });
      expect(result[0].user).toBeNull();
      const expectedKeys = [...Object.keys(CONTACT_READ_SCALAR_SELECT), 'user'].sort();
      expect(Object.keys(result[0]).sort()).toEqual(expectedKeys);
      expect('invitationToken' in result[0]).toBe(false);
      expect(JSON.stringify(result)).not.toContain('live-secret-token');
    });
  });
});

describe('OrganizationsService — workspace read guards', () => {
  it.each([undefined, ''])(
    'rejects a missing workspace before querying (%p)',
    async (workspaceId) => {
      const findMany = jest.fn();
      const count = jest.fn();
      const groupBy = jest.fn();
      const tx = { organization: { findMany, count, groupBy } };
      const workspaceContext = {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
      };
      const svc = new OrganizationsService({} as any, workspaceContext as any);

      await expect(svc.findAll(workspaceId as any, user)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(svc.getStats(workspaceId as any, user)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(workspaceContext.runForUser).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(groupBy).not.toHaveBeenCalled();
    },
  );
});

describe.each(['remove', 'togglePortalAccess'] as const)(
  'PO-RLSONLY-2B r2-3 %s workspace guard',
  (method) => {
    it.each([undefined, '', '   '])('rejects %p before any Prisma call', async (workspaceId) => {
      const update = jest.fn().mockResolvedValue({ id: 'org-a', name: 'Example' });
      const tx = { organization: { update } };
      const context = {
        runForUser: jest.fn(async (_user: any, callback: (tx: any) => any) => callback(tx)),
      };
      const svc = new OrganizationsService(tx as any, context as any);
      const call =
        method === 'remove'
          ? svc.remove(workspaceId as string, user, 'org-a')
          : svc.togglePortalAccess(workspaceId as string, user, 'org-a', true);
      await expect(call).rejects.toEqual(new BadRequestException('workspaceId is required'));
      expect(context.runForUser).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  },
);

describe('PO-IDOR-B OrganizationsService parentOrgId must be in-workspace', () => {
  // F3: the mock models a REAL table. A foreign parent (in ws-b) is returned
  // when queried by id ALONE (the vulnerable main behaviour) but NOT when the
  // where carries workspaceId. So the foreign tests only pass if the service
  // actually scopes the lookup to the caller's workspace.
  function world() {
    const orgs = [
      { id: 'parent-foreign', workspaceId: 'ws-b' },
      { id: 'parent-local', workspaceId: 'ws-a' },
    ];
    const create = jest.fn(async ({ data }: any) => ({ id: 'o1', ...data }));
    const update = jest.fn(async ({ data }: any) => ({ id: 'o1', ...data }));
    const findFirst = jest.fn(async ({ where }: any) => {
      const byId = orgs.find((o) => o.id === where.id);
      if (!byId) return null;
      // Honour workspaceId when present in the where (the fix); ignore it when
      // absent (the vulnerable id-only lookup).
      if (where.workspaceId !== undefined && byId.workspaceId !== where.workspaceId) return null;
      return byId;
    });
    const tx = {
      organization: { findFirst, create, update, findUnique: jest.fn() },
      $queryRaw: jest.fn(async () => []),
    } as any;
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    } as any;
    const svc = new OrganizationsService({} as any, workspaceContext);
    return { svc, create, update, findFirst };
  }

  it('create 404s and writes nothing when parentOrgId is foreign', async () => {
    const { svc, create, findFirst } = world();
    await expect(
      svc.create('ws-a', user, { name: 'Child', parentOrgId: 'parent-foreign' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(create).not.toHaveBeenCalled();
    // F4: the lookup where must carry workspaceId.
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws-a' }) }),
    );
  });

  it('create writes when parentOrgId is in this workspace', async () => {
    const { svc, create } = world();
    await svc.create('ws-a', user, { name: 'Child', parentOrgId: 'parent-local' } as any);
    expect(create).toHaveBeenCalled();
  });

  it('update 404s and writes nothing when parentOrgId is foreign', async () => {
    const { svc, update, findFirst } = world();
    await expect(
      svc.update('ws-a', user, 'o1', { parentOrgId: 'parent-foreign' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
    // F4: the lookup where must carry workspaceId.
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws-a' }) }),
    );
  });
});

describe('OrganizationsService - PO-SCOPE-4 single-id lookups and writes carry the workspace', () => {
  const WS = 'ws-a';

  const orgRow = (over: any = {}) => ({
    id: 'o1',
    workspaceId: WS,
    name: 'Org',
    type: 'AGENCY',
    parentOrgId: null,
    isActive: true,
    childOrgs: [],
    contacts: [],
    ...over,
  });

  function makeWorld(
    organization: Record<string, any>,
    queryRawImpl?: (sql: any) => Promise<any[]>,
  ) {
    const tx = {
      organization,
      $queryRaw: jest.fn(async (sql: any) => (queryRawImpl ? queryRawImpl(sql) : [])),
    } as any;
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    } as any;
    const svc = new OrganizationsService({} as any, workspaceContext);
    return { svc, tx };
  }

  // A row that lives in ANOTHER workspace. The fake DB has no RLS: it hands
  // the row back unless the where clause pins workspaceId to the caller's ws
  // (then findUnique returns null and update raises P2025, the real Prisma
  // no-match signal the service already maps to 404). On main (where = { id }
  // only) the row is returned, so the 404 expectations below FAIL without the
  // PO-SCOPE-4 pin.
  const foreignFindUnique = () => {
    const foreign = orgRow({ workspaceId: 'ws-foreign' });
    return jest.fn(async ({ where }: any) =>
      where.workspaceId === undefined || where.workspaceId === foreign.workspaceId ? foreign : null,
    );
  };

  const foreignUpdate = () => {
    const foreign = orgRow({ workspaceId: 'ws-foreign' });
    return jest.fn(async ({ where }: any) => {
      if (where.workspaceId === undefined || where.workspaceId === foreign.workspaceId) {
        return foreign;
      }
      throw new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
        code: 'P2025',
        clientVersion: '5.8.0',
      });
    });
  };

  it('findOne pins workspaceId next to id in the findUnique where clause', async () => {
    const findUnique = jest.fn().mockResolvedValue(orgRow());
    const { svc } = makeWorld({ findUnique });

    await svc.findOne(WS, user, 'o1');

    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', workspaceId: WS } }),
    );
  });

  it('findOne 404s when the row belongs to another workspace (mock returns null)', async () => {
    const { svc } = makeWorld({ findUnique: foreignFindUnique() });

    await expect(svc.findOne(WS, user, 'o1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('update pins workspaceId next to id in the write where clause', async () => {
    const update = jest.fn().mockResolvedValue(orgRow());
    const { svc } = makeWorld({ update });

    await svc.update(WS, user, 'o1', { name: 'Renamed' } as any);

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', workspaceId: WS } }),
    );
  });

  it('update 404s when the row belongs to another workspace (P2025 on ws mismatch)', async () => {
    const { svc } = makeWorld({ update: foreignUpdate() });

    await expect(svc.update(WS, user, 'o1', { name: 'Renamed' } as any)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('remove pins workspaceId next to id in the soft-delete write where clause', async () => {
    const update = jest.fn().mockResolvedValue(orgRow({ isActive: false }));
    const { svc } = makeWorld({ update });

    await svc.remove(WS, user, 'o1');

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', workspaceId: WS } }),
    );
  });

  it('remove 404s when the row belongs to another workspace (P2025 on ws mismatch)', async () => {
    const { svc } = makeWorld({ update: foreignUpdate() });

    await expect(svc.remove(WS, user, 'o1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('getContacts pins workspaceId next to id in the findUnique where clause', async () => {
    const findUnique = jest.fn().mockResolvedValue(orgRow({ contacts: [] }));
    const { svc } = makeWorld({ findUnique });

    await svc.getContacts(WS, user, 'o1');

    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', workspaceId: WS } }),
    );
  });

  it('getContacts 404s when the row belongs to another workspace (mock returns null)', async () => {
    const { svc } = makeWorld({ findUnique: foreignFindUnique() });

    await expect(svc.getContacts(WS, user, 'o1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('togglePortalAccess pins workspaceId next to id in the write where clause', async () => {
    const update = jest.fn().mockResolvedValue(orgRow({ portalAccessEnabled: true }));
    const { svc } = makeWorld({ update });

    await svc.togglePortalAccess(WS, user, 'o1', true);

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', workspaceId: WS } }),
    );
  });

  it('togglePortalAccess 404s when the row belongs to another workspace (P2025 on ws mismatch)', async () => {
    const { svc } = makeWorld({ update: foreignUpdate() });

    await expect(svc.togglePortalAccess(WS, user, 'o1', true)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('getHierarchy pins workspaceId in the root lookup and 404s on a foreign row', async () => {
    const findUnique = foreignFindUnique();
    const { svc, tx } = makeWorld({ findUnique });

    await expect(svc.getHierarchy(WS, user, 'o1')).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('getHierarchy carries the caller workspaceId into the recursive subtree query', async () => {
    const captured: any[] = [];
    const findUnique = jest.fn().mockResolvedValue(orgRow({ id: 'root', childOrgs: [] }));
    const { svc } = makeWorld({ findUnique }, async (sql: any) => {
      captured.push(sql);
      return [];
    });

    await svc.getHierarchy(WS, user, 'root');

    expect(captured).toHaveLength(1);
    // Prisma.sql template: the workspace must be one of the bound parameters
    // of the subtree CTE (RLS stays the fence; this is the second wall).
    expect(captured[0].values).toContain(WS);
  });
});

describe('OrganizationsService.getStats — PO-FREE-WALK-1 F-1 (empty Free org)', () => {
  const WS = 'ws-free';
  const statsUser = { id: 'u1', email: 'a@x.co' } as any;

  const makeStatsWorld = (groupByRows: any[]) => {
    const tx = {
      organization: {
        count: jest.fn(async () => 0),
        groupBy: jest.fn(async () => groupByRows),
      },
      contact: { count: jest.fn(async () => 0) },
    } as any;
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    } as any;
    const svc = new OrganizationsService({} as any, workspaceContext);
    return { svc, tx };
  };

  it('answers byType with ALL four OrgType counts when the active groupBy is empty', async () => {
    // A brand-new Free workspace (or one whose only org is inactive) has NO
    // active orgs: the active-only groupBy returns [] and the reduce must
    // still produce every OrgType key as a number. The frontend renders
    // stats.byType.agency / .business / .individual with no guard.
    const { svc, tx } = makeStatsWorld([]);

    const stats = await svc.getStats(WS, statsUser);

    expect(stats.byType).toEqual({ agency: 0, business: 0, individual: 0, partner: 0 });
    expect(stats.total).toBe(0);
    expect(stats.active).toBe(0);
    // The stats call is active-only: groupBy ran on the active subset.
    expect(tx.organization.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isActive: true }) }),
    );
  });

  it('counts each OrgType once from a non-empty active groupBy', async () => {
    const { svc } = makeStatsWorld([
      { type: 'AGENCY', _count: 2 },
      { type: 'PARTNER', _count: 1 },
    ]);

    const stats = await svc.getStats(WS, statsUser);

    expect(stats.byType).toEqual({ agency: 2, business: 0, individual: 0, partner: 1 });
    expect(stats.total).toBe(0);
  });
});

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
