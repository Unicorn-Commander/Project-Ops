import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AutomationRule } from '@prisma/client';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
import { roles, suite, workspaceFixture } from './rlsonly.harness';

suite.each(roles)('PO-RLSONLY-2A b: automation writes as %s', (role) => {
  const fx = workspaceFixture(role);
  let service: AutomationsService;
  let a: AutomationRule;
  let b: AutomationRule;

  beforeEach(async () => {
    service = new AutomationsService(
      fx.workspace,
      fx.config,
      {} as any,
      {} as any,
      new AutomationContext(),
    );
    const create = (workspaceId: string) =>
      fx.admin.automationRule.create({
        data: {
          workspaceId,
          name: 'Example rule',
          trigger: 'TASK_CREATED',
          actions: [],
          createdById: fx.user.id,
        },
      });
    a = await create(fx.wsA);
    b = await create(fx.wsB);
  });

  const call = (operation: 'update' | 'remove', workspaceId: string, id: string) =>
    operation === 'update'
      ? service.update(workspaceId, fx.user, id, { name: 'Changed by A' })
      : service.remove(workspaceId, fx.user, id);

  it.each(['update', 'remove'] as const)(
    '%s refuses B with 404 and leaves B unchanged',
    async (operation) => {
      await expect(call(operation, fx.wsA, b.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(await fx.admin.automationRule.findUnique({ where: { id: b.id } })).toEqual(b);
    },
  );

  describe.each(['update', 'remove'] as const)('%s', (operation) => {
    it.each([undefined, '', '   '])(
      'rejects workspace %p before any query',
      async (workspaceId) => {
        const run = jest.spyOn(fx.workspace, 'runForUser');
        await expect(call(operation, workspaceId as string, a.id)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(run).not.toHaveBeenCalled();
        expect(fx.queries).toEqual([]);
      },
    );

    it('also fences the write if the row moves to B after the existence read', async () => {
      let moved: AutomationRule | undefined;
      fx.beforeWrite = async (params) => {
        if (params.model !== 'AutomationRule' || params.args.where.id !== a.id) return;
        moved = await fx.admin.automationRule.update({
          where: { id: a.id },
          data: { workspaceId: fx.wsB },
        });
      };
      // Match the response for the same id when it was already outside A.
      const missing = new NotFoundException(`Automation rule ${a.id} not found`);
      await expect(call(operation, fx.wsA, a.id)).rejects.toMatchObject({
        message: missing.message,
        response: missing.getResponse(),
        status: missing.getStatus(),
      });
      await expect(call(operation, fx.wsA, a.id)).rejects.toMatchObject({
        message: missing.message,
        response: missing.getResponse(),
        status: missing.getStatus(),
      });
      expect(moved).toBeDefined();
      expect(await fx.admin.automationRule.findUnique({ where: { id: a.id } })).toEqual(moved);
    });
  });

  it('updates and removes A normally', async () => {
    await expect(
      service.update(fx.wsA, fx.user, a.id, { name: 'A changed' }),
    ).resolves.toMatchObject({ id: a.id, name: 'A changed' });
    await service.remove(fx.wsA, fx.user, a.id);
    expect(await fx.admin.automationRule.findUnique({ where: { id: a.id } })).toBeNull();
    expect(await fx.admin.automationRule.findUnique({ where: { id: b.id } })).toEqual(b);
  });
});
