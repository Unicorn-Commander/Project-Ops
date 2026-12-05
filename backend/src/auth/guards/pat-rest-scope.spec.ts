import 'reflect-metadata';
import { ExecutionContext, ForbiddenException, Get, Post } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PAT_READ_ONLY_MESSAGE, PAT_ROUTE_UNMAPPED_MESSAGE } from './pat-scope.guard';
import { PatScope } from './pat-scope.decorator';
import { WorkspacesController } from '../../workspaces/workspaces.controller';
import { TriageController } from '../../triage/triage.controller';

const WS = '0190a000-7e57-7000-8000-00000000b007';
const PAT = 'po_pat_example';

// Decorated fixture classes, written the way a real controller is: the guard
// reads the resource through the Nest Reflector only, so the metadata must sit
// where @PatScope puts it (constructor for a class, handler for a method).
@PatScope('tasks')
class TasksController {
  @Get()
  list() {}
  @Post()
  create() {}
}

@PatScope('documents')
class DocumentsController {
  @Get()
  list() {}
}

@PatScope('projects')
class ProjectsController {
  @Post()
  create() {}
}

// no @PatScope: PAT is refused on every route (deny unmapped).
class BillingController {
  @Get()
  list() {}
}

// A handler-level @PatScope overrides the controller's resource.
@PatScope('tasks')
class MixedController {
  @Get()
  list() {}
  @PatScope('documents')
  @Get(':id/documents')
  documents() {}
}

// Only one handler is mapped; the other is unmapped (deny).
class HandlerOnlyController {
  @PatScope('tasks')
  @Get('mapped')
  mapped() {}
  @Get('unmapped')
  unmapped() {}
}

const EVERY_SCOPE = [
  'read:projects',
  'write:projects',
  'read:tasks',
  'write:tasks',
  'read:documents',
  'write:documents',
  'read:organizations',
  'write:organizations',
  'write:billing',
];

function makeGuard(
  scopes: string[],
  workspaceId: string | null = WS,
  reflector: Reflector | null = new Reflector(),
): JwtAuthGuard {
  const patService = {
    findByPlaintext: async () => ({
      workspaceId,
      user: { id: 'u1', email: 'a@example.com', keycloakId: null },
      token: { id: 'pat-1', scopes, workspaceId },
    }),
  };
  const moduleRef = { get: () => patService } as unknown as ModuleRef;
  const guard = new JwtAuthGuard(reflector as Reflector, moduleRef);
  // A session JWT: the Passport branch resolves a user with no req.pat.
  (guard as any).__proto__.__proto__.canActivate = jest.fn(async () => true);
  return guard;
}

function ctx(
  method: string,
  path: string,
  controller: object = TasksController,
  bearer = PAT,
): ExecutionContext {
  const req: any = {
    method,
    url: path,
    headers: { authorization: `Bearer ${bearer}` },
    params: {},
  };
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => undefined }) as any,
    getHandler: () => ({}) as any,
    getClass: () => controller,
  } as unknown as ExecutionContext;
}

/** A context whose handler is the real method of a decorated fixture class. */
function ctxFor(
  method: string,
  path: string,
  controller: object,
  handler: string,
  bearer = PAT,
): ExecutionContext {
  const c: any = ctx(method, path, controller, bearer);
  c.getHandler = () => (controller as any).prototype[handler];
  return c as ExecutionContext;
}

const WRITE_ROUTES: Array<[string, string]> = [
  ['POST', '/api/v1/tasks'],
  ['DELETE', '/api/v1/tasks/t-1'],
  ['PUT', '/api/v1/tasks/t-1'],
  ['PATCH', '/api/v1/tasks/t-1'],
];

describe('PO-TOK-1 PAT write scope on REST', () => {
  it.each(WRITE_ROUTES)('read-only PAT cannot %s %s', async (method, path) => {
    const guard = makeGuard(['read:tasks']);
    const p = guard.canActivate(ctx(method, path, TasksController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it.each(WRITE_ROUTES)('write PAT may %s %s', async (method, path) => {
    const guard = makeGuard(['read:tasks', 'write:tasks']);
    await expect(guard.canActivate(ctx(method, path, TasksController))).resolves.toBe(true);
  });

  it('read-only PAT may GET, HEAD and OPTIONS on its resource', async () => {
    const guard = makeGuard(['read:tasks']);
    for (const m of ['GET', 'HEAD', 'OPTIONS']) {
      await expect(guard.canActivate(ctx(m, '/api/v1/tasks', TasksController))).resolves.toBe(true);
    }
  });

  it('session JWT (no PAT) may write', async () => {
    const guard = makeGuard([]);
    await expect(
      guard.canActivate(ctx('POST', '/api/v1/tasks', TasksController, 'session.jwt.value')),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(
        ctx('DELETE', '/api/v1/documents/doc-1', DocumentsController, 'session.jwt.value'),
      ),
    ).resolves.toBe(true);
  });

  it('MCP endpoint stays gated per tool, not by method', async () => {
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('POST', '/api/v1/mcp');
    c.getClass = () => class McpController {};
    await expect(guard.canActivate(c)).resolves.toBe(true);
  });
});

describe('PO-CDX30-A1 PAT route scopes (resource-mapped, deny unmapped)', () => {
  it('read:tasks PAT may GET tasks route', async () => {
    const guard = makeGuard(['read:tasks']);
    await expect(guard.canActivate(ctx('GET', '/api/v1/tasks', TasksController))).resolves.toBe(
      true,
    );
  });

  it('read:tasks PAT cannot GET documents route (403)', async () => {
    const guard = makeGuard(['read:tasks']);
    const p = guard.canActivate(ctx('GET', '/api/v1/documents', DocumentsController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('write:projects PAT may POST projects route', async () => {
    const guard = makeGuard(['write:projects']);
    await expect(
      guard.canActivate(ctx('POST', '/api/v1/projects', ProjectsController)),
    ).resolves.toBe(true);
  });

  it('write:projects PAT cannot POST tasks route (resource mismatch, 403)', async () => {
    const guard = makeGuard(['write:projects']);
    const p = guard.canActivate(ctx('POST', '/api/v1/tasks', TasksController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('write:projects PAT cannot POST billing route (unmapped, 403)', async () => {
    const guard = makeGuard(['write:projects']);
    const p = guard.canActivate(ctx('POST', '/api/v1/billing', BillingController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });

  it('any PAT on undecorated controller is refused: GET', async () => {
    const guard = makeGuard(['read:tasks']);
    const p = guard.canActivate(ctx('GET', '/api/v1/billing', BillingController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });

  it('any PAT on undecorated controller is refused: POST', async () => {
    const guard = makeGuard(['write:tasks']);
    const p = guard.canActivate(ctx('POST', '/api/v1/billing', BillingController));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });

  it('session user is unaffected: may read and write any route', async () => {
    const guard = makeGuard([]);
    for (const [method, path, ctrl] of [
      ['GET', '/api/v1/tasks', TasksController],
      ['GET', '/api/v1/documents', DocumentsController],
      ['POST', '/api/v1/projects', ProjectsController],
      ['POST', '/api/v1/billing', BillingController],
      ['DELETE', '/api/v1/tasks/t-1', TasksController],
    ] as Array<[string, string, object]>) {
      await expect(guard.canActivate(ctx(method, path, ctrl, 'session.jwt.value'))).resolves.toBe(
        true,
      );
    }
  });

  it('McpController is unaffected: read-only PAT may POST', async () => {
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('POST', '/api/v1/mcp');
    c.getClass = () => class McpController {};
    await expect(guard.canActivate(c)).resolves.toBe(true);
  });

  it('handler-level @PatScope overrides the controller-level resource', async () => {
    const docs = makeGuard(['read:documents']);
    // The documents-scoped handler on a tasks controller is a documents route.
    await expect(
      docs.canActivate(ctxFor('GET', '/api/v1/tasks/t-1/documents', MixedController, 'documents')),
    ).resolves.toBe(true);
    // The undecorated handler on the same controller stays a tasks route.
    const p = docs.canActivate(ctxFor('GET', '/api/v1/tasks', MixedController, 'list'));
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('handler-level @PatScope mismatch is refused', async () => {
    const tasks = makeGuard(['read:tasks', 'write:tasks']);
    const p = tasks.canActivate(
      ctxFor('GET', '/api/v1/tasks/t-1/documents', MixedController, 'documents'),
    );
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('handler-level @PatScope on an undecorated controller maps only that handler', async () => {
    const guard = makeGuard(['read:tasks']);
    await expect(
      guard.canActivate(ctxFor('GET', '/api/v1/odd/mapped', HandlerOnlyController, 'mapped')),
    ).resolves.toBe(true);
    const p = guard.canActivate(
      ctxFor('GET', '/api/v1/odd/unmapped', HandlerOnlyController, 'unmapped'),
    );
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });

  it('rv223r2 MAJOR: with no Reflector the PAT is refused (fail closed, no fallback read)', async () => {
    const guard = makeGuard(EVERY_SCOPE, WS, null);
    for (const [method, path, controller, handler] of [
      ['GET', '/api/v1/tasks', TasksController, 'list'],
      ['POST', '/api/v1/tasks', TasksController, 'create'],
      ['GET', '/api/v1/tasks/t-1/documents', MixedController, 'documents'],
    ] as Array<[string, string, object, string]>) {
      const p = guard.canActivate(ctxFor(method, path, controller, handler));
      await expect(p).rejects.toThrow(ForbiddenException);
      await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
    }
  });

  it('no @PatScope is refused (deny unmapped)', async () => {
    const guard = makeGuard(['read:projects', 'write:projects']);
    const p = guard.canActivate(ctxFor('GET', '/api/v1/billing', BillingController, 'list'));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });

  // rv223r2 BLOCKER: the workspaces controller has no PAT resource, so a PAT is
  // refused on it, read-only or write-scoped, before the method rule runs.
  // A read-only PAT must never create or rename a workspace.
  const WORKSPACE_ROUTES: Array<[string, string, 'create' | 'rename' | 'listMembers']> = [
    ['POST', '/api/v1/workspaces', 'create'],
    ['PATCH', `/api/v1/workspaces/${WS}`, 'rename'],
    ['GET', `/api/v1/workspaces/${WS}/members`, 'listMembers'],
  ];
  const EVERY_WRITE_SCOPE = [
    'write:projects',
    'write:tasks',
    'write:documents',
    'write:organizations',
    'write:billing',
    'write:time',
    'write:automations',
    'write:approvals',
  ];

  const workspacesCtx = (method: string, path: string, handler: string, bearer = PAT) =>
    ctxFor(method, path, WorkspacesController, handler, bearer);

  it.each(WORKSPACE_ROUTES)(
    'read-only PAT is refused %s %s on WorkspacesController (403 unmapped)',
    async (method, path, handler) => {
      const guard = makeGuard(['read:projects', 'read:tasks', 'read:documents', 'read:activity']);
      const p = guard.canActivate(workspacesCtx(method, path, handler));
      await expect(p).rejects.toThrow(ForbiddenException);
      await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
    },
  );

  it.each(WORKSPACE_ROUTES)(
    'PAT holding every write scope is refused %s %s on WorkspacesController (403 unmapped)',
    async (method, path, handler) => {
      const guard = makeGuard(EVERY_WRITE_SCOPE);
      const p = guard.canActivate(workspacesCtx(method, path, handler));
      await expect(p).rejects.toThrow(ForbiddenException);
      await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
    },
  );

  it('a session user still passes the guard on WorkspacesController', async () => {
    const guard = makeGuard([]);
    for (const [method, path, handler] of WORKSPACE_ROUTES) {
      await expect(
        guard.canActivate(workspacesCtx(method, path, handler, 'session.jwt.value')),
      ).resolves.toBe(true);
    }
  });

  // Triage writes Task rows, so its routes need the tasks scope (as on MCP),
  // never approvals; create-project writes a project and its tasks and is
  // unmapped (refused to every PAT).
  it('a write:approvals PAT cannot rule a triage proposal (needs tasks)', async () => {
    const guard = makeGuard(['read:approvals', 'write:approvals']);
    for (const [method, handler] of [
      ['POST', 'approve'],
      ['POST', 'bulk'],
      ['POST', 'reject'],
      ['GET', 'proposals'],
    ]) {
      const p = guard.canActivate(ctxFor(method, '/api/v1/triage', TriageController, handler));
      await expect(p).rejects.toThrow(ForbiddenException);
      await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
    }
  });

  it('a tasks PAT reads and rules triage proposals; read:tasks cannot rule', async () => {
    const write = makeGuard(['read:tasks', 'write:tasks']);
    for (const [method, handler] of [
      ['GET', 'inbox'],
      ['GET', 'proposals'],
      ['POST', 'approve'],
      ['POST', 'reject'],
      ['POST', 'bulk'],
    ]) {
      await expect(
        write.canActivate(ctxFor(method, '/api/v1/triage', TriageController, handler)),
      ).resolves.toBe(true);
    }
    const read = makeGuard(['read:tasks']);
    const p = read.canActivate(ctxFor('POST', '/api/v1/triage', TriageController, 'approve'));
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('triage create-project is refused to every PAT (unmapped)', async () => {
    const guard = makeGuard(EVERY_SCOPE.concat(['read:approvals', 'write:approvals']));
    const p = guard.canActivate(
      ctxFor('POST', '/api/v1/triage/create-project', TriageController, 'createProject'),
    );
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });
});
