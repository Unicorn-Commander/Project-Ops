import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { TriageController } from './triage.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

/**
 * `RolesGuard` lets a request through when a route carries no `@Roles`
 * metadata, so the two triage READ routes used to be open to every workspace
 * member, CLIENT included. Every triage route must now name its roles.
 */
describe('TriageController role gates', () => {
  const routes = [
    'ingest',
    'inbox',
    'proposals',
    'bulk',
    'approve',
    'reject',
    'createProject',
  ] as const;

  function canActivate(method: (typeof routes)[number], role: UserRole): boolean {
    const handler = TriageController.prototype[method];
    const context = {
      getHandler: () => handler,
      getClass: () => TriageController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as any;
    return new RolesGuard(new Reflector()).canActivate(context);
  }

  it.each(routes)('%s names ADMIN/MANAGER/STAFF and never CLIENT', (method) => {
    const roles = Reflect.getMetadata(ROLES_KEY, TriageController.prototype[method]);
    expect(roles).toEqual([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF]);
  });

  it.each(['inbox', 'proposals'] as const)('%s refuses a CLIENT', (method) => {
    expect(canActivate(method, UserRole.CLIENT)).toBe(false);
  });

  it.each(['inbox', 'proposals'] as const)('%s admits STAFF, MANAGER and ADMIN', (method) => {
    for (const role of [UserRole.STAFF, UserRole.MANAGER, UserRole.ADMIN]) {
      expect(canActivate(method, role)).toBe(true);
    }
  });
});
