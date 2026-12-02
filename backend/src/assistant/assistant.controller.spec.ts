import { RolesGuard } from '../common/guards/roles.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { effectiveRoleOf } from '../common/workspace/effective-role';
import { AssistantController, ASSISTANT_CHAT_FAILED } from './assistant.controller';

const user = {
  id: 'u1',
  email: 'user@example.com',
} as any;

/**
 * PO-SEAT-4: a failed assistant turn returns a fixed message; the raw error
 * (Brigade URL, status detail, stack) goes to the server log only, redacted.
 */
describe('AssistantController.chat failure path (PO-SEAT-4)', () => {
  const brigadeDetail = 'Brigade upstream 502 from https://brigade.internal.example.com/api/v1';

  function makeController(chatImpl: jest.Mock) {
    const assistant = { chat: chatImpl } as any;
    const controller = new AssistantController(assistant);
    const error = jest.fn();
    const logger = {
      error: (message: string) => error(message),
      warn: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
    };
    (controller as any).logger = logger;
    return { controller, error, logger };
  }

  it('returns the fixed message and never the raw error text', async () => {
    const failing = new Error(brigadeDetail);
    const { controller, error } = makeController(
      jest.fn(async () => {
        throw failing;
      }),
    );

    const result = await controller.chat({ user } as any, { message: 'hello' } as any);

    expect(result).toEqual({ content: '', error: ASSISTANT_CHAT_FAILED });
    expect(JSON.stringify(result)).not.toContain(brigadeDetail);
    expect(JSON.stringify(result)).not.toContain('brigade.internal.example.com');
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('logs the raw error (redacted) at error level for the operator', async () => {
    const failing = new Error(brigadeDetail);
    const { controller, error } = makeController(
      jest.fn(async () => {
        throw failing;
      }),
    );

    await controller.chat({ user } as any, { message: 'hello' } as any);

    const logged = error.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain(user.email);
    expect(logged).toContain(brigadeDetail);
  });

  it('a working turn passes the reply through untouched', async () => {
    const reply = { content: 'Hi Ada', messageId: 'm1' };
    const { controller } = makeController(jest.fn(async () => reply));

    await expect(controller.chat({ user } as any, { message: 'hello' } as any)).resolves.toBe(
      reply,
    );
  });
});

/**
 * PO-ASSIST-COST-1: a chat turn spends server-side Brigade inference on the
 * instance key, so the route must gate on the member roles, exactly like the
 * other member-only controllers: a portal CLIENT (never raised by the
 * effective-role rule) gets 403; STAFF and above are allowed.
 */
describe('AssistantController.chat gating (PO-ASSIST-COST-1)', () => {
  const handler = AssistantController.prototype.chat;
  const handlerRoles = Reflect.getMetadata(ROLES_KEY, handler);
  const guards = Reflect.getMetadata('__guards__', handler) ?? [];

  // The guard resolves ROLES_KEY over [handler, class] with the first hit
  // winning; mirror that resolution on the real metadata.
  const resolveRoles = (key: unknown) =>
    key === ROLES_KEY
      ? (Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, AssistantController))
      : undefined;

  it('uses the shared RolesGuard with the member roles (CLIENT excluded)', () => {
    expect(guards).toEqual(expect.arrayContaining([RolesGuard]));
    expect(handlerRoles).toEqual(
      expect.arrayContaining([UserRole.STAFF, UserRole.MANAGER, UserRole.ADMIN]),
    );
    expect(handlerRoles).not.toContain(UserRole.CLIENT);
  });

  it.each([
    [UserRole.CLIENT, false],
    [UserRole.STAFF, true],
    [UserRole.MANAGER, true],
    [UserRole.ADMIN, true],
  ])('effective role %s is %s by the guard rule', (role, allowed) => {
    const guard = new RolesGuard({ getAllAndOverride: resolveRoles } as any);
    const req = { user: { role } };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handler,
      getClass: () => AssistantController,
    };
    expect(guard.canActivate(context as any)).toBe(allowed);
  });

  it('the effective-role rule never raises a CLIENT, so the gate holds after the membership stamp too', () => {
    // WorkspaceMembershipGuard stamps __effectiveRole before RolesGuard runs;
    // pin the CLIENT invariant that the gate above relies on.
    expect(effectiveRoleOf({ role: UserRole.CLIENT, __effectiveRole: UserRole.CLIENT })).toBe(
      UserRole.CLIENT,
    );
    expect(effectiveRoleOf({ role: UserRole.STAFF, __effectiveRole: UserRole.ADMIN })).toBe(
      UserRole.ADMIN,
    );
  });
});
