import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { MembershipStatus, UserRole } from '@prisma/client';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { RolesGuard } from './roles.guard';
import { CapacityService } from '../../capacity/capacity.service';
import { DocumentsService } from '../../documents/documents.service';
import { ProjectsService } from '../../projects/projects.service';
import { MembershipService } from '../../common/workspace/membership.service';
import { QuotePanelService } from '../../customer-ops/quote-panel.service';

/**
 * Client READ boundary (PO-CLIENT-READ-1), the read-side twin of
 * client-write-boundary.spec.ts.
 *
 * A portal CLIENT is an external customer of the workspace. This spec
 * discovers EVERY `@Get` route of every controller and demands an explicit
 * decision for CLIENT:
 *   - CLOSED: an `@Roles(...)` that excludes CLIENT, with RolesGuard on the
 *     route (a `@Roles` without the guard is a silent no-op), refused by the
 *     real RolesGuard; or
 *   - ALLOWED: listed in CLIENT_READ_ALLOWED below with the reason the route
 *     is safe for a client (public, own data, or scoped in the service).
 * A new GET route with neither fails this spec, and an allow-list entry that
 * no longer matches a route (or is closed anyway) fails too.
 *
 * PO-158-P3-2: discovery is not a file-name convention. A controller is any
 * class decorated with `@Controller(` anywhere in `src` (a rename to a
 * non-`*.controller.ts` file would otherwise drop it from the boundary), and
 * a handler is any `@Get` method anywhere on the prototype chain (an
 * inherited handler would otherwise be invisible to `getOwnPropertyNames`).
 * Each allow-list entry that claims service-side scoping (the client's own
 * contact's documents, the client's own project's quote, the client's own
 * capacity row) is verified behaviorally with a fake Prisma: the client sees
 * its own row and not another client's.
 */

/** key = `<file relative to src>#<Class>.<method>` */
const CLIENT_READ_ALLOWED: Record<string, string> = {
  // Public / bootstrap endpoints (no workspace data).
  'auth/auth.controller.ts#AuthController.keycloakLogin': 'public login redirect',
  'auth/auth.controller.ts#AuthController.keycloakCallback': 'public login callback',
  'auth/oauth-discovery/oauth-discovery.controller.ts#OAuthDiscoveryController.getRootMetadata':
    'public discovery document',
  'auth/oauth-discovery/oauth-discovery.controller.ts#OAuthDiscoveryController.getMcpMetadata':
    'public discovery document',
  'health/health.controller.ts#HealthController.check': 'public health probe',
  'health/health.controller.ts#HealthController.liveness': 'public health probe',
  'health/health.controller.ts#HealthController.readiness': 'public health probe',
  'health/health.controller.ts#HealthController.integrations': 'public health probe',
  'health/health.controller.ts#HealthController.mcpMetrics': 'public health probe',
  'health/health.controller.ts#HealthController.mcpMetricsPrometheus': 'public health probe',
  'health/version.controller.ts#VersionController.get': 'public build identity',
  // Service-to-service routes behind their own guard (a CLIENT token fails it).
  'home-summary/home-summary.controller.ts#HomeSummaryController.summary':
    'HomeSummaryCallerGuard (service client)',
  'provisioning/provisioning.controller.ts#ProvisioningController.get':
    'ProvisioningAccessGuard (service client)',
  'provisioning/provisioning.controller.ts#ProvisioningController.getById':
    'ProvisioningAccessGuard (service client)',
  'workspaces/workspace-invitations.controller.ts#WorkspaceInvitationsController.list':
    'InvitationSessionGuard (invitee session)',
  // The caller's own account.
  'auth/auth.controller.ts#AuthController.getProfile': 'own profile',
  'auth/pat/pat.controller.ts#PatController.list': 'own tokens',
  'auth/pat/pat.controller.ts#PatController.scopes': 'static scope catalogue',
  'capacity/capacity.controller.ts#CapacityController.getMyCapacity': 'own capacity',
  'notifications/notifications.controller.ts#NotificationsController.findAll':
    'own notifications (userId scoped)',
  'notifications/notifications.controller.ts#NotificationsController.unreadCount':
    'own notifications (userId scoped)',
  'notifications/notifications.controller.ts#NotificationsController.getPreferences':
    'own preferences',
  'users/users.controller.ts#UsersController.findOne':
    'service refuses any id but the caller own (users.controller.spec)',
  // The curated portal: scoped to the client own linked contact projects.
  'client-portal/client-portal.controller.ts#ClientPortalController.getDashboard': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getProjects': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getProjectDetails': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getProjectQuote': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getDocuments': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getApprovals': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getProjectComments': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getInvoices': 'portal',
  'client-portal/client-portal.controller.ts#ClientPortalController.getInvoiceById': 'portal',
  // Scoped in the service to client-visible items of the client own projects.
  'documents/documents.controller.ts#DocumentsController.findAll':
    'DocumentsService.clientWhere: client-visible UPLOADED docs of own projects',
  'documents/documents.controller.ts#DocumentsController.findByProjectId':
    'goes through findAll (clientWhere)',
  'documents/documents.controller.ts#DocumentsController.findOne':
    'findOneInTx refuses a doc that is not client-visible on an own project',
  'documents/documents.controller.ts#DocumentsController.downloadFile': 'findOneInTx client check',
  'documents/documents.controller.ts#DocumentsController.viewFile': 'findOneInTx client check',
  'documents/documents.controller.ts#DocumentsController.generateDownloadUrl':
    'findOneInTx client check',
  'quotes/quote-panel.controller.ts#QuotePanelController.getProjectQuote':
    'ProjectsService.findOne visibility, client-masked panel',
};

function allTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) allTsFiles(full, out);
    else if (/\.ts$/.test(entry) && !/\.spec\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * A controller is any class decorated with `@Controller(` in any source file:
 * the file-name convention (`*.controller.ts`) would miss a controller that
 * lives in a renamed file, and the decorator is what makes NestJS route it.
 */
const decoratedClasses = new Map<string, string>();
for (const file of allTsFiles(path.join(process.cwd(), 'src')).sort()) {
  const text = fs.readFileSync(file, 'utf8');
  if (!/@Controller\s*\(/.test(text)) continue;
  const rel = path.relative(path.join(process.cwd(), 'src'), file);
  for (const m of text.matchAll(/^export\s+class\s+([A-Za-z0-9_$]+)/gm)) {
    decoratedClasses.set(`${rel}#${m[1]}`, rel);
    decoratedClasses.set(rel, rel);
  }
}

type Route = { key: string; controller: any; method: string; roles?: UserRole[] };

async function discoverGetRoutes(): Promise<Route[]> {
  // VersionController reads package.json with a CommonJS require at load time;
  // this suite runs as ESM, so give it a stand-in (only the route shape matters).
  (globalThis as any).require ??= () => ({ version: '0.0.0' });
  const src = path.join(process.cwd(), 'src');
  const routes: Route[] = [];
  const seen = new Set<string>();
  for (const file of allTsFiles(src).sort()) {
    const rel = path.relative(src, file);
    if (!decoratedClasses.has(rel)) continue;
    let mod: Record<string, unknown>;
    try {
      mod = await import(file);
    } catch {
      // a controller that cannot be imported in this harness still has a file
      // on disk: fail loudly instead of silently leaving it outside the boundary
      throw new Error(`client-read-boundary: cannot import controller file ${rel}`);
    }
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      if (Reflect.getMetadata(PATH_METADATA, exported) === undefined) continue;
      // Walk the WHOLE prototype chain: a handler inherited from a base
      // controller is invisible to getOwnPropertyNames and would escape the
      // boundary (PO-158-P3-2).
      let proto: any = exported.prototype;
      while (proto && proto !== Function.prototype) {
        for (const method of Object.getOwnPropertyNames(proto)) {
          if (method === 'constructor') continue;
          const handler = proto[method];
          if (typeof handler !== 'function') continue;
          if (Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET) continue;
          const key = `${path.relative(src, file)}#${exported.name}.${method}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const roles: UserRole[] | undefined =
            Reflect.getMetadata(ROLES_KEY, handler) ?? Reflect.getMetadata(ROLES_KEY, exported);
          routes.push({ key, controller: exported, method, roles });
        }
        proto = Object.getPrototypeOf(proto);
      }
    }
  }
  return routes;
}

const closed = (r: Route) => !!r.roles && !r.roles.includes(UserRole.CLIENT);

function contextFor(route: Route, role: UserRole): ExecutionContext {
  return {
    getHandler: () => route.controller.prototype[route.method],
    getClass: () => route.controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
  } as unknown as ExecutionContext;
}

function hasRolesGuard(route: Route): boolean {
  const handler = route.controller.prototype[route.method];
  const guards = [
    ...(Reflect.getMetadata(GUARDS_METADATA, route.controller) ?? []),
    ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
  ];
  return guards.includes(RolesGuard);
}

describe('client READ boundary: every GET route has an explicit CLIENT decision', () => {
  let routes: Route[] = [];
  beforeAll(async () => {
    routes = await discoverGetRoutes();
  });

  it('discovers the GET surface', () => {
    expect(routes.length).toBeGreaterThan(80);
  });

  it('no GET route is left without a CLIENT decision', () => {
    const undecided = routes.filter((r) => !closed(r) && !(r.key in CLIENT_READ_ALLOWED));
    expect(undecided.map((r) => r.key)).toEqual([]);
  });

  it('the allow-list has no stale entries and never lists a closed route', () => {
    const byKey = new Map(routes.map((r) => [r.key, r]));
    const stale = Object.keys(CLIENT_READ_ALLOWED).filter(
      (k) => !byKey.has(k) || closed(byKey.get(k)!),
    );
    expect(stale).toEqual([]);
  });

  it('every closed route has RolesGuard (a bare @Roles is a no-op) and 403s a CLIENT', () => {
    const missing: string[] = [];
    for (const route of routes.filter(closed)) {
      if (!hasRolesGuard(route)) {
        missing.push(route.key);
        continue;
      }
      const guard = new RolesGuard(new Reflector());
      expect([route.key, guard.canActivate(contextFor(route, UserRole.CLIENT))]).toEqual([
        route.key,
        false,
      ]);
      // Staff keep working on the same route.
      expect(guard.canActivate(contextFor(route, UserRole.STAFF))).toBe(
        route.roles!.includes(UserRole.STAFF),
      );
    }
    expect(missing).toEqual([]);
  });

  it('the CRM, billing, roster and internal-work reads are closed to a CLIENT', () => {
    const mustBeClosed = [
      'contacts/contacts.controller.ts#ContactsController.findAll',
      'contacts/contacts.controller.ts#ContactsController.getStats',
      'contacts/contacts.controller.ts#ContactsController.findOne',
      'contacts/contacts.controller.ts#ContactsController.findContactProjects',
      'contacts/contacts.controller.ts#ContactsController.getContactBilling',
      'organizations/organizations.controller.ts#OrganizationsController.findAll',
      'organizations/organizations.controller.ts#OrganizationsController.getContacts',
      'dashboard/dashboard.controller.ts#DashboardController.getOverview',
      'reporting/reporting.controller.ts#ReportingController.portfolio',
      'time-tracking/time-entries.controller.ts#TimeEntriesController.list',
      'time-tracking/reports.controller.ts#ReportsController.exportCsv',
      'workspaces/workspaces.controller.ts#WorkspacesController.listMembers',
      'custom-fields/custom-fields.controller.ts#CustomFieldsController.findAll',
      'saved-views/saved-views.controller.ts#SavedViewsController.findAll',
    ];
    const byKey = new Map(routes.map((r) => [r.key, r]));
    expect(mustBeClosed.filter((k) => !byKey.has(k) || !closed(byKey.get(k)!))).toEqual([]);
  });
});

// ── PO-158-P3-3: the allow-list entries that claim service-side scoping are
//    verified behaviorally — a CLIENT sees its own row and not another
//    client's, through the real service code with a fake Prisma. ─────────────

const WS = 'ws_1';
const CLIENT_A = { id: 'client_a', role: UserRole.CLIENT, keycloakId: null } as any;
const CLIENT_B = { id: 'client_b', role: UserRole.CLIENT, keycloakId: null } as any;

const QUOTE_META = (id: string, number: string, withCache: boolean) => ({
  quote: {
    customer_ops_quote_id: id,
    number,
    version: 2,
    share_url: `https://co.example/share/${id}`,
    schedule_ids: ['sched_1'],
  },
  ...(withCache
    ? {
        quoteSummary: {
          title: 'Portal build',
          currency: 'USD',
          status: 'accepted',
          totals: {
            one_time_total_cents: 10000,
            milestone_total_cents: 20000,
            recurring_monthly_cents: 500,
          },
        },
      }
    : {}),
});

/**
 * The fake Prisma returns rows that satisfy the WHERE the service actually
 * built, exactly as the real database would: `satisfiesDocumentWhere`
 * evaluates every clause of `clientWhere` against a row, and
 * `satisfiesProjectWhere` evaluates the project visibility filter
 * (id + createdById / contact.userId / members). A service regression that
 * drops a clause (isClientVisible, status, the contact fence, the client
 * visibility OR) makes the fake hand back a row that satisfies the broken
 * WHERE, and the assertions on the returned rows fail.
 */
function satisfiesDocumentWhere(where: any, row: any): boolean {
  if (!where || !Array.isArray(where.AND)) return false;
  const clauses = where.AND;
  const eq = (a: unknown, b: unknown) => a === b;
  for (const clause of clauses) {
    if (clause === null || typeof clause !== 'object') continue;
    if ('workspaceId' in clause && !eq(row.workspaceId, clause.workspaceId)) return false;
    if ('isClientVisible' in clause && !eq(row.isClientVisible, clause.isClientVisible))
      return false;
    if ('status' in clause && !eq(row.status, clause.status)) return false;
    if (clause.project && !row.project) return false;
    if (clause.project) {
      if (
        'workspaceId' in clause.project &&
        !eq(row.project.workspaceId, clause.project.workspaceId)
      )
        return false;
      const contact = clause.project.contact;
      if (contact) {
        const c = row.project.contact ?? {};
        if ('userId' in contact && !eq(c.userId, contact.userId)) return false;
        if ('workspaceId' in contact && !eq(c.workspaceId, contact.workspaceId)) return false;
        if ('isActive' in contact && !eq(c.isActive, contact.isActive)) return false;
        if (
          'portalAccessEnabled' in contact &&
          !eq(c.portalAccessEnabled, contact.portalAccessEnabled)
        )
          return false;
      }
    }
    if (Array.isArray(clause.OR)) {
      const hit = clause.OR.some((c: any) => {
        if ('createdById' in c) return eq(row.createdById, c.createdById);
        if (c.contact && 'userId' in c.contact) return eq(row.contact?.userId, c.contact.userId);
        if (c.members && 'some' in c.members)
          return (row.members ?? []).some((m: any) => eq(m.userKey, c.members.some.userKey));
        return false;
      });
      if (!hit) return false;
    }
  }
  return true;
}

function projectMatches(args: any, row: any): boolean {
  const where = args?.where;
  if (where?.AND) {
    for (const clause of where.AND) {
      if (clause === null || typeof clause !== 'object') continue;
      if ('id' in clause && clause.id !== row.id) return false;
      if (Array.isArray(clause.OR)) {
        const hit = clause.OR.some((c: any) => {
          if ('createdById' in c) return c.createdById === row.createdById;
          if (c.contact && 'userId' in c.contact) return row.contact?.userId === c.contact.userId;
          if (c.members && 'some' in c.members)
            return (row.members ?? []).some((m: any) => m.userKey === c.members.some.userKey);
          return false;
        });
        if (!hit) return false;
      }
    }
  }
  return true;
}

/**
 * The stored row the fence is evaluated against (the database side): for
 * proj_a the contact IS CLIENT_A, so `contact.userId` carries the client id
 * the WHERE clause filters on.
 */
function storedProjectRow(id: string, row: any): any {
  return id === 'proj_a'
    ? {
        ...row,
        contact: {
          id: 'contact_a',
          userId: 'client_a',
          firstName: 'Client',
          lastName: 'A',
          email: 'client_a@example.com',
          phone: null,
          company: 'Client A Inc',
        },
      }
    : { ...row, contact: null };
}

/**
 * The row the service hands back: the Prisma `include` SELECTs a contact
 * shape WITHOUT userId (id/firstName/lastName/email/phone/company), so the
 * returned row is the stored row with that selected contact shape.
 */
function projectRowFor(id: string, row: any): any {
  const stored = storedProjectRow(id, row);
  return {
    ...stored,
    contact: stored.contact
      ? {
          id: stored.contact.id,
          firstName: stored.contact.firstName,
          lastName: stored.contact.lastName,
          email: stored.contact.email,
          phone: stored.contact.phone,
          company: stored.contact.company,
        }
      : null,
  };
}

function txThatReturns(rows: unknown) {
  return {
    project: { findFirst: jest.fn().mockResolvedValue(rows) },
    document: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    task: {
      groupBy: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}

function fakeWorkspaceContext(): any {
  return {
    resolveAuthorized: jest.fn().mockResolvedValue(WS),
    runForUser: jest.fn(async (_user: any, fn: (tx: any) => Promise<unknown>, _ws: string) =>
      fn(txThatReturns(null)),
    ),
  };
}

/**
 * The real MembershipService with a fake membership row, the way the
 * application wires it: ProjectsService.projectCaller resolves through
 * resolveProjectCaller([this.membership, this.workspaceContext]), which
 * prefers a source that carries `projectCaller` (the real service) over the
 * bare context double. `workspaceRole` null = the suite role map's portal
 * membership (a read-all CLIENT under tenancy: canReadAllProjects is false
 * for a non-STAFF, so the client relation fence applies).
 */
function fakeMembershipFor(client: any, workspaceRole: any = null): any {
  const membership = new MembershipService(
    {
      membership: {
        findUnique: jest.fn(async () => ({
          role: workspaceRole,
          status: MembershipStatus.ACTIVE,
          workspace: { status: 'active' },
        })),
      },
    } as any,
    {
      get: (k: string) => (k === 'PROJECT_OPS_TENANCY_ENABLED' ? 'true' : undefined),
    } as any,
  );
  void client;
  return membership;
}

/**
 * PO159-R2-5: BOTH clients are seeded as ACTIVE members of the workspace.
 * getMyCapacity resolves members by membership.userKey (keycloakId or local
 * id), so key each client's membership by its local id.
 */
function fakePrismaForCapacity(clients: Array<{ id: string; weeklyCapacityHours: number }>): any {
  return {
    membership: {
      findMany: jest.fn().mockResolvedValue(
        clients.map((c, i) => ({
          userKey: c.id,
          status: MembershipStatus.ACTIVE,
          createdAt: new Date(`2026-01-0${i + 1}`),
        })),
      ),
    },
    user: {
      findMany: jest.fn().mockResolvedValue(
        clients.map((c, i) => ({
          id: c.id,
          keycloakId: null,
          email: `${c.id}@example.com`,
          firstName: 'Client',
          lastName: `C${i + 1}`,
          weeklyCapacityHours: c.weeklyCapacityHours,
        })),
      ),
    },
  };
}

/**
 * The fake Customer-Ops port: the quoteId->summary table stands in for the
 * server-side entitlement check (a client may only be entitled to the quote
 * of its own project), and every call is recorded with the project it was
 * asked for. A service regression that fetches the live summary for a
 * project the client is not entitled to is caught by `lastCall` + the
 * cached-fallback assertions.
 */
function fakeOps(allowed: Set<string>, summaries: Record<string, any>) {
  const calls: Array<{ quoteId: string; projectOpsProjectId: string }> = [];
  return {
    calls,
    isConfigured: () => true,
    getQuoteSummary: jest
      .fn()
      .mockImplementation(async (args: { quoteId: string; projectOpsProjectId: string }) => {
        calls.push({ quoteId: args.quoteId, projectOpsProjectId: args.projectOpsProjectId });
        return allowed.has(args.quoteId)
          ? { ok: true, summary: summaries[args.quoteId] }
          : { ok: false, reason: 'FORBIDDEN', message: 'denied by Customer-Ops' };
      }),
  };
}

const OWN_PROJECT_ROW = {
  id: 'proj_a',
  projectNumber: 'P-00001',
  title: 'Portal build',
  status: 'IN_PROGRESS',
  description: 'A portal for client A',
  clientName: 'Client A Inc',
  createdById: 'creator_a',
  createdBy: { id: 'creator_a', email: 'creator_a@example.com' },
  contact: null,
  metadata: QUOTE_META('co_quote_a', 'Q-100', false),
  budgetHours: null,
  budgetAmount: null,
  documents: [],
  comments: [],
  _count: { documents: 0, comments: 0 },
};

describe('PO-158-P3-3: CLIENT scoped allow-list entries are scoped to the caller', () => {
  it("DocumentsService: a CLIENT lists only its own contact's client-visible docs", async () => {
    const visibleA = {
      id: 'doc_a',
      workspaceId: WS,
      projectId: 'proj_a',
      fileName: 'a.pdf',
      fileSize: 10,
      mimeType: 'application/pdf',
      status: 'UPLOADED',
      isClientVisible: true,
      description: null,
      uploadedAt: new Date('2026-11-01'),
      project: {
        workspaceId: WS,
        contact: {
          userId: CLIENT_A.id,
          workspaceId: WS,
          isActive: true,
          portalAccessEnabled: true,
        },
      },
    };
    const visibleB = {
      ...visibleA,
      id: 'doc_b',
      fileName: 'b.pdf',
      project: {
        workspaceId: WS,
        contact: {
          userId: CLIENT_B.id,
          workspaceId: WS,
          isActive: true,
          portalAccessEnabled: true,
        },
      },
    };
    const hiddenA = {
      ...visibleA,
      id: 'doc_a_hidden',
      fileName: 'a-draft.pdf',
      isClientVisible: false,
    };
    const pendingA = {
      ...visibleA,
      id: 'doc_a_pending',
      fileName: 'a-pending.pdf',
      status: 'PENDING',
    };
    const rows = [visibleA, visibleB, hiddenA, pendingA];
    const tx = txThatReturns(rows);
    // The fake Prisma behaves like the real one: it returns the rows that
    // satisfy the WHERE the service built. A clientWhere missing
    // isClientVisible / status / the contact fence widens the set.
    tx.document.findMany.mockImplementation(async (args: any) =>
      rows.filter((r) => satisfiesDocumentWhere(args.where, r)),
    );
    tx.document.count.mockImplementation(
      async (args: any) => rows.filter((r) => satisfiesDocumentWhere(args.where, r)).length,
    );
    const svc = new DocumentsService({} as any, {} as any, {} as any, fakeWorkspaceContext());
    (svc as any).workspaceContext.runForUser.mockImplementation(async (_u, fn) => fn(tx));

    const res = await svc.findAll(WS, CLIENT_A);
    expect(res.documents.map((d: any) => d.id)).toEqual(['doc_a']);
    expect(res.total).toBe(1);
    // the client-facing projection never carries internal fields
    expect(res.documents[0]).not.toHaveProperty('isClientVisible');

    // The WHERE the service actually built (documents.service.ts clientWhere):
    // isClientVisible: true, the UPLOADED status filter and the contact fence
    // on the caller's own contact.
    const clause = tx.document.findMany.mock.calls[0][0].where.AND.find(
      (w: any) => w && 'isClientVisible' in w,
    );
    expect(clause).toBeDefined();
    expect(clause.isClientVisible).toBe(true);
    expect(clause.status).toBe('UPLOADED');
    expect(clause.project.contact).toEqual({
      userId: CLIENT_A.id,
      workspaceId: WS,
      isActive: true,
      portalAccessEnabled: true,
    });
  });

  it('ProjectsService: a CLIENT cannot read a project it did not create and is not the contact of', async () => {
    const svc = new ProjectsService(
      {} as any,
      {} as any,
      fakeWorkspaceContext(),
      {} as any,
      undefined,
      fakeMembershipFor(CLIENT_A),
    );
    // The fake returns only rows that satisfy the visibility WHERE the
    // service built (id + the client relation OR).
    const other = {
      ...OWN_PROJECT_ROW,
      id: 'proj_b',
      projectNumber: 'P-00002',
      title: 'Another project',
    };
    const tx = txThatReturns(null);
    tx.project.findFirst.mockImplementation(async (args: any) =>
      projectMatches(args, storedProjectRow('proj_b', other))
        ? projectRowFor('proj_b', other)
        : null,
    );
    (svc as any).workspaceContext.runForUser.mockImplementation(async (_u, fn) => fn(tx));
    await expect(svc.findOne(WS, CLIENT_A, 'proj_b')).rejects.toThrow(/not found/i);
    expect(tx.project.findFirst).toHaveBeenCalledTimes(1);
    // the visibility WHERE must fence CLIENT_A: createdById / contact.userId / members
    const clauses = tx.project.findFirst.mock.calls[0][0].where.AND[1];
    const fence = JSON.stringify(clauses);
    expect(fence).toContain('client_a');
  });

  it('ProjectsService: a CLIENT reads its own (contact) project, masked', async () => {
    const svc = new ProjectsService(
      {} as any,
      {} as any,
      fakeWorkspaceContext(),
      {} as any,
      undefined,
      // The same portal membership as the negative test above: the client
      // relation fence (createdById / contact.userId / members) applies, and
      // proj_a is returned because CLIENT_A is its contact.
      fakeMembershipFor(CLIENT_A),
    );
    // proj_a's contact IS CLIENT_A, so the client relation fence matches.
    const row = OWN_PROJECT_ROW;
    const tx = txThatReturns(row);
    tx.project.findFirst.mockImplementation(async (args: any) =>
      projectMatches(args, storedProjectRow('proj_a', row)) ? projectRowFor('proj_a', row) : null,
    );
    (svc as any).workspaceContext.runForUser.mockImplementation(async (_u, fn) => fn(tx));
    // The service returns withProjectQuote(project, user): the exact row it
    // read, minus the client-masked project fields (budgetHours / budgetAmount
    // and friends), plus the client-masked quote: the number, version and
    // share_url only (internal notes / valid_until / rates never cross the
    // boundary).
    const found: any = await svc.findOne(WS, CLIENT_A, 'proj_a');
    expect(found).toEqual({
      id: 'proj_a',
      projectNumber: 'P-00001',
      title: 'Portal build',
      status: 'IN_PROGRESS',
      description: 'A portal for client A',
      clientName: 'Client A Inc',
      createdById: 'creator_a',
      createdBy: { id: 'creator_a', email: 'creator_a@example.com' },
      contact: {
        id: 'contact_a',
        firstName: 'Client',
        lastName: 'A',
        email: 'client_a@example.com',
        phone: null,
        company: 'Client A Inc',
      },
      // schedule_ids is a staff-only panel field (QuotePanelService) and is
      // dropped from the client projection here.
      metadata: {
        quote: {
          number: 'Q-100',
          version: 2,
          share_url: 'https://co.example/share/co_quote_a',
        },
      },
      quote: {
        number: 'Q-100',
        version: 2,
        share_url: 'https://co.example/share/co_quote_a',
      },
      documents: [],
      comments: [],
      _count: { documents: 0, comments: 0 },
    });
  });

  it("QuotePanelService: a CLIENT gets the masked quote of its own project, never another project's", async () => {
    const ownSummary = {
      customer_ops_quote_id: 'co_quote_a',
      number: 'Q-100',
      version: 2,
      title: 'Portal build',
      status: 'accepted',
      totals: {
        currency: 'USD',
        one_time_total_cents: 10000,
        milestone_total_cents: 20000,
        recurring_monthly_cents: 500,
        one_time_plus_milestones_cents: 30000,
        hourly_rate_cents: 12500,
      },
      share_url: 'https://co.example/share/Q-100',
      valid_until: '2026-12-31',
      accepted_at: '2026-11-01',
      internal_notes: 'staff-only negotiation notes',
    };
    const otherSummary = {
      ...ownSummary,
      customer_ops_quote_id: 'co_quote_b',
      number: 'Q-200',
      share_url: 'https://co.example/share/Q-200',
      internal_notes: 'staff-only notes for client B',
    };
    // Customer-Ops is the entitlement boundary: only the quote of the
    // client's own project is entitled. The fake records every call with the
    // project id it was asked for, so a regression that fetches the live
    // summary for another project is visible in `calls` AND in the degraded
    // panel (only the cached summary is client-entitled).
    const ops = fakeOps(new Set(['co_quote_a']), {
      co_quote_a: ownSummary,
      co_quote_b: otherSummary,
    });
    const svc = new QuotePanelService(ops as any);

    const own = await svc.buildPanel(
      { id: 'proj_a', metadata: QUOTE_META('co_quote_a', 'Q-100', false) },
      'client',
      { workspaceId: WS },
    );
    expect(ops.calls).toEqual([{ quoteId: 'co_quote_a', projectOpsProjectId: 'proj_a' }]);
    expect(own.linked).toBe(true);
    expect(own.source).toBe('customer-ops');
    expect(own.degraded).toBeNull();
    // whitelist by construction: internal fields are dropped, not blocked
    expect(own.quote).toEqual({
      number: 'Q-100',
      version: 2,
      title: 'Portal build',
      status: 'accepted',
      totals: {
        currency: 'USD',
        one_time_total_cents: 10000,
        milestone_total_cents: 20000,
        recurring_monthly_cents: 500,
        one_time_plus_milestones_cents: 30000,
      },
      share_url: 'https://co.example/share/Q-100',
    });
    expect(own).not.toHaveProperty('schedule_ids');
    expect(own).not.toHaveProperty('configured');

    // another client probing a quote id it is not entitled to: the read-through
    // is denied and the panel degrades to the cached summary (the one written
    // at accept time, itself client-whitelisted) — never the live summary
    const other = await svc.buildPanel(
      { id: 'proj_b', metadata: QUOTE_META('co_quote_b', 'Q-200', true) },
      'client',
      { workspaceId: WS },
    );
    expect(ops.calls).toEqual([
      { quoteId: 'co_quote_a', projectOpsProjectId: 'proj_a' },
      { quoteId: 'co_quote_b', projectOpsProjectId: 'proj_b' },
    ]);
    expect(other.linked).toBe(true);
    expect(other.source).toBe('cached');
    expect(other.degraded?.reason).toBe('FORBIDDEN');
    // the cached summary, not the live one: no Q-200 live data, no internal notes
    expect(other.quote).toEqual(
      expect.objectContaining({
        number: 'Q-200',
        title: 'Portal build',
        status: 'accepted',
      }),
    );
    expect(other.quote).not.toEqual(
      expect.objectContaining({ share_url: 'https://co.example/share/Q-200' }),
    );
    expect(JSON.stringify(other)).not.toContain('staff-only');
  });

  it("CapacityService: /capacity/me returns the caller's own row, and not another client's", async () => {
    // PO159-R2-5: BOTH clients are seeded as active members, so B's call is
    // not refused for lack of membership; the row fence is the point under
    // test.
    const prisma = fakePrismaForCapacity([
      { id: CLIENT_A.id, weeklyCapacityHours: 40 },
      { id: CLIENT_B.id, weeklyCapacityHours: 20 },
    ]);
    const svcA = new CapacityService(prisma as any, fakeWorkspaceContext());
    const aLoads = [
      { assignedToId: CLIENT_A.id, _sum: { estimatedHours: 10 }, _count: { _all: 3 } },
    ];
    const aLoadsUnestimated = [{ assignedToId: CLIENT_A.id, _count: { _all: 3 } }];
    (svcA as any).workspaceContext.runForUser.mockImplementation(
      async (_u: any, fn: (tx: any) => Promise<unknown>, _ws: string) =>
        fn({
          task: {
            groupBy: jest
              .fn()
              .mockImplementation(async (args: any) =>
                args.estimatedHours === null ? aLoadsUnestimated : aLoads,
              ),
          },
        }),
    );

    const mine = await svcA.getMyCapacity(WS, CLIENT_A, '2026-11-16', '2026-11-22');
    expect(mine.users.map((u: any) => u.userId)).toEqual([CLIENT_A.id]);
    expect(mine.users[0]).toMatchObject({ committedHours: 10, taskCount: 3, unestimatedCount: 3 });
    expect(mine.totals).toMatchObject({ committedHours: 10, taskCount: 3, unestimatedCount: 3 });

    // CLIENT_B is a member too: the service must still return ONLY B's row.
    const svcB = new CapacityService(prisma as any, fakeWorkspaceContext());
    (svcB as any).workspaceContext.runForUser.mockImplementation(
      async (_u: any, fn: (tx: any) => Promise<unknown>, _ws: string) =>
        fn({
          task: {
            groupBy: jest.fn().mockResolvedValue([]),
          },
        }),
    );
    const theirs = await svcB.getMyCapacity(WS, CLIENT_B, '2026-11-16', '2026-11-22');
    expect(theirs.users.map((u: any) => u.userId)).toEqual([CLIENT_B.id]);
    // B's row is B's: zero load (A's 10h / 3 tasks must not appear), B's
    // pro-rated capacity from B's 20h/week budget.
    expect(theirs.users[0]).toMatchObject({
      committedHours: 0,
      taskCount: 0,
      unestimatedCount: 0,
      utilizationPct: 0,
      capacityHours: 20,
    });
  });
});
