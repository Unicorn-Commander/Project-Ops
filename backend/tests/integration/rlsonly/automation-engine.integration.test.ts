import { BadRequestException } from '@nestjs/common';
import { AutomationRule } from '@prisma/client';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
import { roles, suite, workspaceFixture } from './rlsonly.harness';

suite.each(roles)('PO-RLSONLY-2A a: engine as %s', (role) => {
  const fx = workspaceFixture(role);
  let service: AutomationsService;
  const notify = jest.fn(async () => ({}));

  beforeEach(() => {
    notify.mockClear();
    service = new AutomationsService(
      fx.workspace,
      fx.config,
      {} as any,
      { create: notify } as any,
      new AutomationContext(),
    );
  });

  it('an A event runs only the enabled matching A rule; B stays byte-identical', async () => {
    const createRule = (workspaceId: string, name: string, enabled = true) =>
      fx.admin.automationRule.create({
        data: {
          workspaceId,
          name,
          enabled,
          trigger: 'TASK_CREATED',
          conditions: [],
          actions: [{ type: 'notify', params: { userId: fx.user.id, message: name } }],
          createdById: fx.user.id,
        },
      });
    const a = await createRule(fx.wsA, 'A rule');
    const b = await createRule(fx.wsB, 'B rule');
    const disabled = await createRule(fx.wsA, 'Disabled', false);
    const other = await createRule(fx.wsA, 'Other trigger');
    await fx.admin.automationRule.update({
      where: { id: other.id },
      data: { trigger: 'TASK_COMPLETED' },
    });

    const fired = await service.runRulesForEvent('TASK_CREATED', {
      workspaceId: fx.wsA,
      taskId: 'example-task',
      actorId: fx.user.id,
    });
    expect(fired).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: fx.wsA }));
    expect(await fx.admin.automationRule.findUnique({ where: { id: b.id } })).toEqual(b);
    expect(await fx.admin.automationRule.findUnique({ where: { id: a.id } })).toMatchObject({
      runCount: 1,
    });
    for (const id of [disabled.id, other.id]) {
      expect(await fx.admin.automationRule.findUnique({ where: { id } })).toMatchObject({
        runCount: 0,
      });
    }
  });

  it('leaves counters unchanged if a rule moves to B before the counter write', async () => {
    const rule = await fx.admin.automationRule.create({
      data: {
        workspaceId: fx.wsA,
        name: 'Moving rule',
        trigger: 'TASK_CREATED',
        actions: [{ type: 'notify', params: { userId: fx.user.id, message: 'Example' } }],
        createdById: fx.user.id,
      },
    });
    let moved: AutomationRule | undefined;
    fx.beforeWrite = async (params) => {
      if (params.model !== 'AutomationRule' || params.args.where.id !== rule.id) return;
      moved = await fx.admin.automationRule.update({
        where: { id: rule.id },
        data: { workspaceId: fx.wsB },
      });
    };

    await expect(
      service.runRulesForEvent('TASK_CREATED', {
        workspaceId: fx.wsA,
        taskId: 'example-task',
        actorId: fx.user.id,
      }),
    ).resolves.toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(moved).toBeDefined();
    expect(await fx.admin.automationRule.findUnique({ where: { id: rule.id } })).toEqual(moved);
  });

  it.each([undefined, '', '   '])('rejects workspace %p before any query', async (workspaceId) => {
    const run = jest.spyOn(fx.workspace, 'runInWorkspace');
    await expect(
      service.runRulesForEvent('TASK_CREATED', {
        workspaceId: workspaceId as string,
        taskId: 'example-task',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(run).not.toHaveBeenCalled();
    expect(fx.queries).toEqual([]);
  });
});
