import 'reflect-metadata';
import { ExecutionContext, ForbiddenException, Get } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PAT_READ_ONLY_MESSAGE, PAT_ROUTE_UNMAPPED_MESSAGE } from './pat-scope.guard';
import { PatScope, PatScopeExempt } from './pat-scope.decorator';

const WS = '0190a000-7e57-7000-8000-00000000b007';
const PAT = 'po_pat_example';

// Decorated fixture classes: the guard reads the resource via Reflector, so
// the fixture classes must carry real @PatScope metadata.
class TasksHandler {
  @Get()
  list() {}
}
class TasksController {}
PatScope('tasks')(TasksController);
PatScope('tasks')(TasksController, 'list');

class DocumentsHandler {
  @Get()
  list() {}
}
class DocumentsController {}
PatScope('documents')(DocumentsController);
PatScope('documents')(DocumentsController, 'list');

class ProjectsController {}
PatScope('projects')(ProjectsController);

class BillingController {}
// no @PatScope: PAT is refused on every route (deny unmapped).

function makeGuard(scopes: string[], workspaceId: string | null = WS): JwtAuthGuard {
  const patService = {
    findByPlaintext: async () => ({
      workspaceId,
      user: { id: 'u1', email: 'a@example.com', keycloakId: null },
      token: { id: 'pat-1', scopes, workspaceId },
    }),
  };
  const moduleRef = { get: () => patService } as unknown as ModuleRef;
  const reflector = new Reflector();
  const guard = new JwtAuthGuard(reflector, moduleRef);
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

  it('handler-level @PatScope overrides controller-level', async () => {
    const guard = makeGuard(['read:documents']);
    class HandlerController {}
    class Handler {
      read() {}
    }
    PatScope('documents')(HandlerController, 'read');
    const c: any = ctx('GET', '/api/v1/tasks/documents');
    c.getHandler = () => Handler.prototype.read;
    c.getClass = () => HandlerController;
    await expect(guard.canActivate(c)).resolves.toBe(true);
  });

  it('handler-level @PatScope mismatch is refused', async () => {
    const guard = makeGuard(['read:tasks']);
    class HandlerController {}
    class Handler {
      read() {}
    }
    PatScope('documents')(HandlerController, 'read');
    const c: any = ctx('GET', '/api/v1/tasks/documents');
    c.getHandler = () => Handler.prototype.read;
    c.getClass = () => HandlerController;
    const p = guard.canActivate(c);
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('handler-level @PatScopeExempt is allowed (unmapped route, any PAT, any method)', async () => {
    class ExemptHandlerController {}
    class ExemptHandler {
      create() {}
    }
    PatScopeExempt(ExemptHandlerController, 'create');
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('POST', '/api/v1/workspaces');
    c.getHandler = () => ExemptHandler.prototype.create;
    c.getClass = () => ExemptHandlerController;
    await expect(guard.canActivate(c)).resolves.toBe(true);
    const read: any = ctx('GET', '/api/v1/workspaces');
    read.getHandler = () => ExemptHandler.prototype.create;
    read.getClass = () => ExemptHandlerController;
    await expect(guard.canActivate(read)).resolves.toBe(true);
  });

  it('handler-level @PatScope resolves through the prototype-chain handler', async () => {
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('GET', '/api/v1/tasks');
    c.getHandler = () => TasksHandler.prototype.list;
    c.getClass = () => TasksController;
    await expect(guard.canActivate(c)).resolves.toBe(true);

    // A route mapped to documents via its handler is refused for a tasks
    // read-only PAT (resource mismatch, 403).
    const mismatch: any = ctx('GET', '/api/v1/documents');
    mismatch.getHandler = () => DocumentsHandler.prototype.list;
    mismatch.getClass = () => DocumentsController;
    const p = guard.canActivate(mismatch);
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('controller-level @PatScopeExempt resolves through the prototype-chain handler', async () => {
    class ExemptController {}
    PatScopeExempt(ExemptController, undefined as unknown as string | symbol, undefined);
    class ExemptRouteHandler {
      create() {}
    }
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('POST', '/api/v1/workspaces');
    c.getHandler = () => ExemptRouteHandler.prototype.create;
    c.getClass = () => ExemptController;
    await expect(guard.canActivate(c)).resolves.toBe(true);
  });

  it('handler-level @PatScope takes precedence over controller-level @PatScopeExempt', async () => {
    class ExemptController {}
    class Handler {
      read() {}
    }
    PatScopeExempt(ExemptController, undefined as unknown as string | symbol, undefined);
    PatScope('tasks')(ExemptController, 'read');
    const guard = makeGuard(['read:documents']);
    const c: any = ctx('GET', '/api/v1/tasks');
    c.getHandler = () => Handler.prototype.read;
    c.getClass = () => ExemptController;
    const p = guard.canActivate(c);
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('controller-level @PatScopeExempt is allowed (unmapped route, any PAT, any method)', async () => {
    class ExemptController {}
    PatScopeExempt(ExemptController, undefined as unknown as string | symbol, undefined);
    const guard = makeGuard(['write:projects']);
    for (const [method, path] of [
      ['GET', '/api/v1/workspaces/ws-1'],
      ['POST', '/api/v1/workspaces'],
      ['PATCH', '/api/v1/workspaces/ws-1'],
    ] as Array<[string, string]>) {
      const c: any = ctx(method, path, ExemptController);
      c.getHandler = () => undefined;
      await expect(guard.canActivate(c)).resolves.toBe(true);
    }
  });

  it('@PatScopeExempt does not loosen a mapped route: scope rule still applies', async () => {
    class MappedExemptController {}
    PatScope('tasks')(MappedExemptController);
    PatScopeExempt(MappedExemptController, undefined as unknown as string | symbol, undefined);
    const guard = makeGuard(['read:tasks']);
    // A read-only tasks PAT is still refused a POST (write method) on the
    // mapped route: @PatScopeExempt only suppresses the deny-unmapped
    // refusal, it does not grant write access on a mapped resource.
    const c: any = ctx('POST', '/api/v1/tasks', MappedExemptController);
    c.getHandler = () => TasksHandler.prototype.list;
    const p = guard.canActivate(c);
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it('no @PatScope and no @PatScopeExempt is still refused (deny unmapped)', async () => {
    class PlainController {}
    const guard = makeGuard(['read:projects', 'write:projects']);
    const c: any = ctx('GET', '/api/v1/billing', PlainController);
    c.getHandler = () => undefined;
    const p = guard.canActivate(c);
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_ROUTE_UNMAPPED_MESSAGE);
  });
});
