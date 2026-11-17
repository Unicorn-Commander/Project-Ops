import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole, WorkspaceRole } from '@prisma/client';
import { RolesGuard } from './roles.guard';
import { Roles } from '../decorators/roles.decorator';
import { stampEffectiveRole } from '../workspace/effective-role';
import { UsersController } from '../../users/users.controller';
import { OperatorUsersController } from '../../users/operator-users.controller';
import { InstanceOperatorGuard } from './instance-operator.guard';
import { GUARDS_METADATA } from '@nestjs/common/constants';

/**
 * RolesGuard reads the EFFECTIVE role: a customer org owner is STAFF globally
 * (no longer a global ADMIN) and reaches @Roles(ADMIN) routes in THEIR
 * workspace through the OWNER membership the membership guard stamped; a
 * plain member does not; an operator (global ADMIN) is unchanged.
 */
describe('RolesGuard (effective role)', () => {
  class Handlers {
    @Roles(UserRole.ADMIN)
    adminOnly() {}

    @Roles(UserRole.ADMIN, UserRole.MANAGER)
    managerOrAdmin() {}

    open() {}
  }

  const guard = new RolesGuard(new Reflector());
  const ctx = (user: any, handler: keyof Handlers): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: () => Handlers.prototype[handler],
      getClass: () => Handlers,
    }) as unknown as ExecutionContext;

  const staff = () => ({ id: 'u', role: UserRole.STAFF }) as any;

  it('lets a workspace OWNER who is STAFF globally through @Roles(ADMIN)', () => {
    const owner = staff();
    stampEffectiveRole(owner, WorkspaceRole.OWNER);
    expect(guard.canActivate(ctx(owner, 'adminOnly'))).toBe(true);
    expect(guard.canActivate(ctx(owner, 'managerOrAdmin'))).toBe(true);
  });

  it('lets a workspace MANAGER through @Roles(ADMIN, MANAGER) but not @Roles(ADMIN)', () => {
    const manager = staff();
    stampEffectiveRole(manager, WorkspaceRole.MANAGER);
    expect(guard.canActivate(ctx(manager, 'managerOrAdmin'))).toBe(true);
    expect(guard.canActivate(ctx(manager, 'adminOnly'))).toBe(false);
  });

  it('refuses a plain MEMBER, and a STAFF user with no stamp, on @Roles(ADMIN)', () => {
    const member = staff();
    stampEffectiveRole(member, WorkspaceRole.MEMBER);
    expect(guard.canActivate(ctx(member, 'adminOnly'))).toBe(false);
    expect(guard.canActivate(ctx(staff(), 'adminOnly'))).toBe(false);
    expect(guard.canActivate(ctx(staff(), 'managerOrAdmin'))).toBe(false);
  });

  it('keeps a global ADMIN (operator) on @Roles(ADMIN) even as a MEMBER elsewhere', () => {
    const operator = { id: 'op', role: UserRole.ADMIN } as any;
    stampEffectiveRole(operator, WorkspaceRole.MEMBER);
    expect(guard.canActivate(ctx(operator, 'adminOnly'))).toBe(true);
  });

  it('never raises a CLIENT through a membership', () => {
    const client = { id: 'c', role: UserRole.CLIENT } as any;
    stampEffectiveRole(client, WorkspaceRole.OWNER);
    expect(guard.canActivate(ctx(client, 'adminOnly'))).toBe(false);
  });

  it('passes routes with no @Roles and trusted federation actors', () => {
    expect(guard.canActivate(ctx(staff(), 'open'))).toBe(true);
    const federated = {
      switchToHttp: () => ({ getRequest: () => ({ federationActor: 'meeting-ops' }) }),
      getHandler: () => Handlers.prototype.adminOnly,
      getClass: () => Handlers,
    } as unknown as ExecutionContext;
    expect(guard.canActivate(federated)).toBe(true);
  });

  // The routes that MUST stay operator-only are fenced on the WORKSPACE, not
  // the role, so an effective ADMIN in a customer workspace cannot reach them.
  it('operator user routes keep InstanceOperatorGuard, workspace user routes do not', () => {
    const operatorGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, OperatorUsersController);
    expect(operatorGuards).toContain(InstanceOperatorGuard);
    const workspaceGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, UsersController);
    expect(workspaceGuards).not.toContain(InstanceOperatorGuard);
  });
});
