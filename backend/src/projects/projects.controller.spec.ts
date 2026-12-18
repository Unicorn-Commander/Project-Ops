import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { globalValidationPipeOptions } from '../common/http/validation-pipe-options';
import { ProjectsController } from './projects.controller';
import { PAT_RESOURCE_KEY } from '../auth/guards/pat-scope.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { Reflector } from '@nestjs/core';
import { PAT_PREFIX } from '../auth/pat/pat.constants';
import { UserRole, WorkspaceRole } from '@prisma/client';

const unsupportedViewerRole = 'VIEWER' as UserRole;

/**
 * Gate tests for the project create route. `RolesGuard` returns true when a
 * route carries no `@Roles` metadata, so `POST /projects` was previously
 * reachable by a CLIENT. It must now require ADMIN/MANAGER/STAFF, matching the
 * other non-read project routes.
 */
describe('ProjectsController gating', () => {
  it('is guarded by Jwt + Roles + WorkspaceMembership at the class level', () => {
    const guards = Reflect.getMetadata('__guards__', ProjectsController) ?? [];
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, RolesGuard, WorkspaceMembershipGuard]),
    );
  });

  it('restricts POST /projects to ADMIN/MANAGER/STAFF (not CLIENT)', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, ProjectsController.prototype.create);
    expect(roles).toEqual([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF]);
    expect(roles).not.toContain(UserRole.CLIENT);
  });

  it('delegates create to the service with workspace, user and body', () => {
    const projects = { create: jest.fn(() => 'created') } as any;
    const c = new ProjectsController(projects);
    const user = { id: 'u1', role: UserRole.STAFF } as any;
    const dto = { title: 'New project' } as any;

    expect(c.create('ws', user, dto)).toBe('created');
    expect(projects.create).toHaveBeenCalledWith('ws', user, dto);
  });

  it('delegates clone with the addressed source workspace', () => {
    const projects = { clone: jest.fn(() => 'cloned') } as any;
    const c = new ProjectsController(projects);
    const user = { id: 'u1', role: UserRole.STAFF } as any;
    const dto = { targetWorkspaceId: 'workspace-b', dueDateMode: 'shift' } as any;

    expect(c.clone('workspace-a', user, 'project-template', dto)).toBe('cloned');
    expect(projects.clone).toHaveBeenCalledWith(user, 'project-template', dto, 'workspace-a');
  });
});

describe('ProjectsController item route role gates', () => {
  const routes = ['findOne', 'getBudget', 'update', 'updateStatus', 'clone'] as const;
  const requiredRoles = [UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF];

  function canActivate(method: (typeof routes)[number] | 'updateBilling', role: UserRole): boolean {
    const reflector = {
      getAllAndOverride: (key: string, targets: unknown[]) => {
        const [handler, controller] = targets as [object, object];
        return Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, controller);
      },
    } as unknown as Reflector;
    const context = {
      getHandler: () => ProjectsController.prototype[method],
      getClass: () => ProjectsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as any;
    return new RolesGuard(reflector).canActivate(context);
  }

  it('runs PAT, membership and role guards on a workspace-addressed billing request', async () => {
    const reflector = new Reflector();
    const membership = new WorkspaceMembershipGuard(
      {
        resolveAndAuthorize: async (_user: unknown, id: string) => id,
        assertWorkspaceOpen: jest.fn(),
        assertCanWrite: jest.fn(),
        projectCaller: async (_user: unknown, id: string) => ({
          workspaceActive: true,
          workspaceRole: id === 'managed' ? WorkspaceRole.MANAGER : WorkspaceRole.MEMBER,
        }),
      } as any,
      reflector,
    );
    async function authorize(workspaceId: string, scopes: string[]) {
      const req = {
        method: 'PATCH',
        headers: { authorization: `Bearer ${PAT_PREFIX}fixture`, 'x-workspace-id': workspaceId },
      };
      const context = {
        getType: () => 'http',
        getClass: () => ProjectsController,
        getHandler: () => ProjectsController.prototype.updateBilling,
        switchToHttp: () => ({ getRequest: () => req }),
      } as any;
      const pats = {
        findByPlaintext: async () => ({
          user: { id: 'staff', role: UserRole.STAFF },
          workspaceId,
          token: { scopes },
        }),
      };
      const auth = new JwtAuthGuard(reflector, { get: () => pats } as any);
      await auth.canActivate(context);
      await membership.canActivate(context);
      return new RolesGuard(reflector).canActivate(context);
    }
    await expect(authorize('managed', ['write:projects'])).rejects.toThrow(/read-only/);
    await expect(authorize('managed', ['write:billing'])).resolves.toBe(true);
    await expect(authorize('ordinary', ['write:billing'])).resolves.toBe(false);
  });

  it('requires billing scope for PATs and an ADMIN or MANAGER role for payment edits', () => {
    expect(Reflect.getMetadata(PAT_RESOURCE_KEY, ProjectsController.prototype.updateBilling)).toBe(
      'billing',
    );
    expect(canActivate('updateBilling', UserRole.STAFF)).toBe(false);
    expect(canActivate('updateBilling', UserRole.CLIENT)).toBe(false);
    expect(canActivate('updateBilling', UserRole.ADMIN)).toBe(true);
    expect(canActivate('updateBilling', UserRole.MANAGER)).toBe(true);
  });

  it.each(routes)('requires ADMIN/MANAGER/STAFF on %s', (method) => {
    expect(Reflect.getMetadata(ROLES_KEY, ProjectsController.prototype[method])).toEqual(
      requiredRoles,
    );
  });

  it.each(routes)('denies CLIENT and unsupported VIEWER on %s', (method) => {
    expect(canActivate(method, UserRole.CLIENT)).toBe(false);
    expect(canActivate(method, unsupportedViewerRole)).toBe(false);
  });

  it.each(routes)('allows staff roles on %s', (method) => {
    for (const role of [UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF]) {
      expect(canActivate(method, role)).toBe(true);
    }
  });
});

describe('ProjectsController.findAll — federated id filters', () => {
  it('passes exact federated filters alongside existing filters to the workspace-scoped service', async () => {
    const findAll = jest.fn().mockResolvedValue({ projects: [], total: 0 });
    const controller = new ProjectsController({ findAll } as any);
    const user = { id: 'u1', role: UserRole.ADMIN } as any;
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';
    const contactOpsContactId = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

    await controller.findAll('ws-1', user, {
      page: 2,
      limit: 10,
      status: 'IN_PROGRESS',
      priority: 'HIGH',
      assignedToId: 'u2',
      customerOpsCustomerId,
      contactOpsContactId,
      sortBy: 'title',
      sortDir: 'asc',
    } as any);

    expect(findAll).toHaveBeenCalledWith('ws-1', user, {
      skip: 10,
      take: 10,
      where: {
        status: 'IN_PROGRESS',
        priority: 'HIGH',
        assignedToId: 'u2',
        customerOpsCustomerId,
        contactOpsContactId,
      },
      orderBy: { title: 'asc' },
    });
  });
});

/**
 * Behavioral check of the guard that actually decides the route: build an
 * ExecutionContext whose handler is `ProjectsController.prototype.create`, with
 * a Reflector that returns the real `@Roles` metadata, and assert the CLIENT
 * is denied while STAFF is allowed.
 */
describe('RolesGuard on POST /projects create', () => {
  function contextFor(role: UserRole) {
    const req = { user: { id: 'u1', role } };
    return {
      getHandler: () => ProjectsController.prototype.create,
      getClass: () => ProjectsController,
      switchToHttp: () => ({ getRequest: () => req }),
    } as any;
  }

  function guard(): RolesGuard {
    const reflector = {
      getAllAndOverride: (key: string, targets: unknown[]) => {
        const [handler, cls] = targets as [object, object];
        return Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, cls);
      },
    } as unknown as Reflector;
    return new RolesGuard(reflector);
  }

  it('denies a CLIENT', () => {
    expect(guard().canActivate(contextFor(UserRole.CLIENT))).toBe(false);
  });

  it('allows ADMIN, MANAGER and STAFF', () => {
    for (const role of [UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF]) {
      expect(guard().canActivate(contextFor(role))).toBe(true);
    }
  });
});

describe('Project payment fields (MA-2)', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);
  const payment = { paymentStatus: 'PAID', amountPaid: 0 };

  it('allows only payment fields on the billing route', async () => {
    const metatype = Reflect.getMetadata(
      'design:paramtypes',
      ProjectsController.prototype,
      'updateBilling',
    ).at(-1);
    const submit = (body: object) => pipe.transform(body, { type: 'body', metatype });
    for (const field of ['paymentDueDate', 'paymentReceivedDate']) {
      await expect(submit({ [field]: '2026-02-29' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(submit({ [field]: '2024-02-29' })).resolves.toMatchObject({
        [field]: '2024-02-29',
      });
    }
    for (const amountPaid of [false, true, '', ' ', '1', -1, 0.001, 1e-7, 100_000_000]) {
      await expect(submit({ amountPaid })).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(submit({ amountPaid: 99_999_999.99 })).resolves.toMatchObject({
      amountPaid: 99_999_999.99,
    });
    await expect(submit(payment)).resolves.toMatchObject(payment);
    await expect(submit({ ...payment, flatFeeInvoicedAt: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(submit({ paymentStatus: 'INVALID' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['create', 'update'] as const)(
    'MA4-2: generic %s accepts an invoice total only at two decimals',
    async (method) => {
      const metatype = Reflect.getMetadata(
        'design:paramtypes',
        ProjectsController.prototype,
        method,
      ).at(-1);
      const fields = method === 'create' ? { title: 'Launch', clientName: 'Example' } : {};
      const submit = (billingAmount: number) =>
        pipe.transform({ ...fields, billingAmount }, { type: 'body', metatype });
      for (const billingAmount of [49.999, 1e-7]) {
        await expect(submit(billingAmount)).rejects.toBeInstanceOf(BadRequestException);
      }
      for (const billingAmount of [0, 49.99, 50]) {
        await expect(submit(billingAmount)).resolves.toMatchObject({ billingAmount });
      }
    },
  );

  it.each(['create', 'update'] as const)(
    'rejects payment fields on generic %s for every role',
    async (method) => {
      const metatype = Reflect.getMetadata(
        'design:paramtypes',
        ProjectsController.prototype,
        method,
      ).at(-1);
      const fields = method === 'create' ? { title: 'Launch', clientName: 'Example' } : {};
      const submit = (body: object) =>
        pipe.transform({ ...fields, ...body }, { type: 'body', metatype });
      await expect(submit(payment)).rejects.toBeInstanceOf(BadRequestException);
      for (const field of [
        { amountPaid: 0 },
        { paymentStatus: 'PAID' },
        { paymentDueDate: null },
        { paymentReceivedDate: null },
      ]) {
        await expect(submit(field)).rejects.toBeInstanceOf(BadRequestException);
      }
      const handler = ProjectsController.prototype[method];
      const guards = Reflect.getMetadata('__guards__', handler) ?? [];
      const req = {
        method: method === 'create' ? 'POST' : 'PATCH',
        pat: { scopes: ['write:projects'] },
        body: { flatFeeAmount: 0 },
      };
      const check = () =>
        guards.every((Guard: any) =>
          new Guard().canActivate({
            getClass: () => ProjectsController,
            switchToHttp: () => ({ getRequest: () => req }),
          }),
        );
      expect(check).toThrow(/read-only/);
      req.pat.scopes.push('write:billing');
      expect(check()).toBe(true);
    },
  );
});
