import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PAT_READ_ONLY_MESSAGE } from './pat-scope.guard';

const WS = '0190a000-7e57-7000-8000-00000000b007';
const PAT = 'po_pat_example';

function makeGuard(scopes: string[], workspaceId: string | null = WS): JwtAuthGuard {
  const patService = {
    findByPlaintext: async () => ({
      workspaceId,
      user: { id: 'u1', email: 'a@example.com', keycloakId: null },
      token: { id: 'pat-1', scopes, workspaceId },
    }),
  };
  const moduleRef = { get: () => patService } as unknown as ModuleRef;
  const reflector = { getAllAndOverride: () => false } as unknown as Reflector;
  const guard = new JwtAuthGuard(reflector, moduleRef);
  // A session JWT: the Passport branch resolves a user with no req.pat.
  (guard as any).__proto__.__proto__.canActivate = jest.fn(async () => true);
  return guard;
}

function ctx(method: string, path: string, bearer = PAT): ExecutionContext {
  const req: any = {
    method,
    url: path,
    headers: { authorization: `Bearer ${bearer}` },
    params: {},
  };
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => undefined }) as any,
    getHandler: () => undefined as any,
    getClass: () => class TasksController {},
  } as unknown as ExecutionContext;
}

const WRITE_ROUTES: Array<[string, string]> = [
  ['POST', '/api/v1/tasks'],
  ['DELETE', '/api/v1/documents/doc-1'],
  ['PUT', '/api/v1/tasks/t-1'],
  ['PATCH', '/api/v1/tasks/t-1'],
];

describe('PO-TOK-1 PAT write scope on REST', () => {
  it.each(WRITE_ROUTES)('read-only PAT cannot %s %s', async (method, path) => {
    const guard = makeGuard(['read:tasks', 'read:documents']);
    const p = guard.canActivate(ctx(method, path));
    await expect(p).rejects.toThrow(ForbiddenException);
    await expect(p).rejects.toThrow(PAT_READ_ONLY_MESSAGE);
  });

  it.each(WRITE_ROUTES)('write PAT may %s %s', async (method, path) => {
    const guard = makeGuard(['read:tasks', 'write:tasks']);
    await expect(guard.canActivate(ctx(method, path))).resolves.toBe(true);
  });

  it('read-only PAT may GET, HEAD and OPTIONS', async () => {
    const guard = makeGuard(['read:tasks']);
    for (const m of ['GET', 'HEAD', 'OPTIONS']) {
      await expect(guard.canActivate(ctx(m, '/api/v1/tasks'))).resolves.toBe(true);
    }
  });

  it('session JWT (no PAT) may write', async () => {
    const guard = makeGuard([]);
    await expect(
      guard.canActivate(ctx('POST', '/api/v1/tasks', 'session.jwt.value')),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(ctx('DELETE', '/api/v1/documents/doc-1', 'session.jwt.value')),
    ).resolves.toBe(true);
  });

  it('MCP endpoint stays gated per tool, not by method', async () => {
    const guard = makeGuard(['read:tasks']);
    const c: any = ctx('POST', '/api/v1/mcp');
    c.getClass = () => class McpController {};
    await expect(guard.canActivate(c)).resolves.toBe(true);
  });
});
