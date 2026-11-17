import 'reflect-metadata';
import { readdirSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { RequestMethod } from '@nestjs/common';
import { GUEST_ACCESS_KEY, GuestAccessMeta } from './guest-access.decorator';

/**
 * The complete list of routes a workspace GUEST can reach (task ed38db55).
 *
 * GuestAccessGuard refuses a guest on every route that is not marked
 * `@GuestAccess(...)`. This spec loads EVERY controller in the source tree and
 * pins the marked routes, so opening a route to guests (or marking a write
 * route by accident) is a visible, reviewed change to this list, and a new
 * controller is closed to guests without anyone having to remember it.
 */
const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// health/version.controller.ts reads package.json with a bare `require` when it
// is loaded, which the ESM test runtime does not define. Give it one, rooted
// where that file lives, so EVERY controller loads and none is skipped.
(globalThis as any).require ??= createRequire(join(srcRoot, 'health', 'version.controller.ts'));

function controllerFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...controllerFiles(full));
    else if (entry.endsWith('.controller.ts')) found.push(full);
  }
  return found.sort();
}

interface Route {
  route: string;
  meta: GuestAccessMeta | undefined;
}

async function allRoutes(): Promise<{ files: number; controllers: number; routes: Route[] }> {
  const files = controllerFiles(srcRoot);
  const routes: Route[] = [];
  let controllers = 0;
  for (const file of files) {
    const module = await import(`./${relative(dirname(fileURLToPath(import.meta.url)), file)}`);
    for (const exported of Object.values(module)) {
      if (typeof exported !== 'function') continue;
      const base = Reflect.getMetadata('path', exported);
      if (base === undefined) continue;
      controllers += 1;
      const prototype = (exported as any).prototype;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const method = Reflect.getMetadata('method', handler);
        if (method === undefined) continue;
        const path = Reflect.getMetadata('path', handler);
        const full = ['', base, path]
          .flatMap((part) => (Array.isArray(part) ? part : [part]))
          .filter((part) => typeof part === 'string' && part !== '' && part !== '/')
          .join('/');
        routes.push({
          route: `${RequestMethod[method]} /${full}`,
          meta:
            Reflect.getMetadata(GUEST_ACCESS_KEY, handler) ??
            Reflect.getMetadata(GUEST_ACCESS_KEY, exported),
        });
      }
    }
  }
  return { files: files.length, controllers, routes };
}

const describeTarget = (meta: GuestAccessMeta) =>
  meta.target ? `${meta.target.kind} from ${meta.target.from}.${meta.target.key}` : 'list';

describe('routes a workspace GUEST can reach', () => {
  let loaded: Awaited<ReturnType<typeof allRoutes>>;
  beforeAll(async () => {
    loaded = await allRoutes();
  });

  it('loads every controller in the source tree', () => {
    expect(loaded.files).toBeGreaterThanOrEqual(38);
    expect(loaded.controllers).toBeGreaterThanOrEqual(loaded.files);
    expect(loaded.routes.length).toBeGreaterThan(200);
  });

  it('is exactly this list of reads', () => {
    const reads = loaded.routes
      .filter((r) => r.meta && r.meta.scope === 'project' && r.meta.write !== true)
      .map((r) => `${r.route} (${describeTarget(r.meta!)})`)
      .sort();
    expect(reads).toEqual(
      [
        'GET /comments (list)',
        'GET /comments/:id (comment from param.id)',
        'GET /comments/project/:projectId (project from param.projectId)',
        'GET /documents (list)',
        'GET /documents/:id (document from param.id)',
        'GET /documents/:id/download (document from param.id)',
        'GET /documents/:id/download-url (document from param.id)',
        'GET /documents/:id/view (document from param.id)',
        'GET /documents/project/:projectId (project from param.projectId)',
        'GET /projects (list)',
        'GET /projects/:id (project from param.id)',
        'GET /projects/:id/members (project from param.id)',
        'GET /tasks (list)',
        'GET /tasks/:id (task from param.id)',
        'GET /tasks/:id/comments (task from param.id)',
        'GET /tasks/:id/subtasks (task from param.id)',
        'GET /tasks/my-tasks (list)',
        'GET /tasks/project/:projectId (project from param.projectId)',
      ].sort(),
    );
  });

  it('is exactly this list of writes, each with a target the guard resolves to a project', () => {
    const writes = loaded.routes
      .filter((r) => r.meta?.write === true)
      .map((r) => `${r.meta!.scope}: ${r.route} (${describeTarget(r.meta!)})`)
      .sort();
    expect(writes).toEqual(
      [
        'project: PATCH /comments/:id (comment from param.id)',
        'project: PATCH /tasks/:id (task from param.id)',
        'project: PATCH /tasks/:id/status (task from param.id)',
        'project: PATCH /tasks/comments/:commentId (taskComment from param.commentId)',
        'project: POST /comments (project from body.projectId)',
        'project: POST /tasks (project from body.projectId)',
        'project: POST /tasks/:id/comments (task from param.id)',
        'project: POST /tasks/:id/complete (task from param.id)',
        'project-manager: DELETE /projects/:id/members/:userKey (project from param.id)',
        'project-manager: POST /projects/:id/members (project from param.id)',
      ].sort(),
    );
  });

  it('never marks a read route as a write, or a write route without a target', () => {
    for (const { route, meta } of loaded.routes) {
      if (!meta || meta.scope === 'self' || meta.scope === 'tools') continue;
      const isRead = /^(GET|HEAD|OPTIONS) /.test(route);
      expect([route, meta.write === true]).toEqual([route, !isRead]);
      if (!isRead) expect([route, !!meta.target]).toEqual([route, true]);
    }
  });

  it('opens only personal token and password routes, and the MCP endpoint, outside a project', () => {
    const other = loaded.routes
      .filter((r) => r.meta && (r.meta.scope === 'self' || r.meta.scope === 'tools'))
      .map((r) => `${r.meta!.scope}: ${r.route}`)
      .sort();
    expect(other).toEqual(
      [
        'self: DELETE /auth/pats/:id',
        'self: GET /auth/pats',
        'self: GET /auth/pats/scopes',
        'self: POST /auth/change-password',
        'self: POST /auth/pats',
        'tools: ALL /mcp',
      ].sort(),
    );
  });

  it.each([
    'GET /workspaces/:workspaceId/members',
    'GET /workspaces/:workspaceId/invitations',
    'GET /audit',
    'GET /reporting/portfolio',
    'GET /capacity',
    'GET /time-reports/utilization',
    'GET /organizations',
    'GET /contacts',
    'POST /billing/drafts',
    'GET /billing-rates',
    'GET /automations',
    'GET /custom-fields',
    'POST /projects',
    'POST /projects/:projectId/clone',
    'GET /triage/inbox',
    'GET /triage/proposals',
    'GET /time-entries',
    'GET /users',
    'GET /notifications',
    'GET /webhooks',
    'GET /saved-views',
    'GET /agents',
    'GET /dashboard/overview',
    'GET /client-portal/projects',
    'POST /assistant/chat',
  ])('%s exists and is closed to a guest', (route) => {
    const match = loaded.routes.filter((r) => r.route === route);
    expect(match).toHaveLength(1);
    expect(match[0].meta).toBeUndefined();
  });
});
