import { BadRequestException } from '@nestjs/common';
import { CustomFieldEntity, CustomFieldType } from '@prisma/client';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { roles, suite, workspaceFixture } from './rlsonly.harness';

suite.each(roles)('PO-RLSONLY-2A d: value validation as %s', (role) => {
  const fx = workspaceFixture(role);
  let service: CustomFieldsService;
  beforeEach(() => {
    service = new CustomFieldsService(fx.prisma, fx.workspace, {} as any);
  });

  describe.each(['TASK', 'PROJECT'] as const)('%s', (entity) => {
    const create = (
      workspaceId: string,
      key: string,
      label: string,
      type: CustomFieldType,
      required = false,
    ) =>
      fx.admin.customFieldDefinition.create({
        data: { workspaceId, entity, key, label, type, required, createdById: fx.user.id },
      });

    describe.each(['transaction', 'user'] as const)('%s entry point', (entry) => {
      const validate = (values: Record<string, unknown>) =>
        entry === 'user'
          ? service.validateValuesForUser(fx.user, fx.wsA, entity, values)
          : fx.prisma.withWorkspace(fx.wsA, fx.user.id, (tx) =>
              service.validateValues(tx, fx.wsA, entity, values),
            );

      it('B required fields do not invalidate A and foreign/unknown keys are stripped', async () => {
        const b = await create(fx.wsB, 'foreign', 'B private label', 'TEXT', true);
        await create(fx.wsA, 'quantity', 'A quantity', 'NUMBER');
        await expect(validate({ quantity: '42', unknown: 'ignored' })).resolves.toEqual({
          quantity: 42,
        });
        await expect(validate({ quantity: 0, foreign: 'ignored' })).resolves.toEqual({
          quantity: 0,
        });
        expect(await fx.admin.customFieldDefinition.findUnique({ where: { id: b.id } })).toEqual(b);
      });

      it('A validation errors never expose B labels', async () => {
        await create(fx.wsB, 'foreign', 'B private label', 'TEXT', true);
        await create(fx.wsA, 'quantity', 'A quantity', 'NUMBER', true);
        const error = await validate({}).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as Error).message).toContain('A quantity');
        expect((error as Error).message).not.toContain('B private label');
        expect((error as Error).message).not.toContain('foreign');
      });

      it('the same key in B cannot replace A coercion or type validation', async () => {
        await create(fx.wsA, 'shared', 'A number', 'NUMBER', true);
        await create(fx.wsB, 'shared', 'B private label', 'TEXT', true);
        await expect(validate({ shared: '7' })).resolves.toEqual({ shared: 7 });
        await expect(validate({ shared: 'invalid' })).rejects.toThrow('A number');
      });
    });
  });

  describe.each(['transaction', 'user'] as const)('%s entry point', (entry) => {
    it.each([undefined, '', '   '])(
      'rejects workspace %p before any query',
      async (workspaceId) => {
        const run = jest.spyOn(fx.workspace, 'runForUser');
        const result =
          entry === 'user'
            ? service.validateValuesForUser(
                fx.user,
                workspaceId as string,
                CustomFieldEntity.TASK,
                {},
              )
            : service.validateValues(fx.prisma, workspaceId as string, CustomFieldEntity.TASK, {});
        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        expect(run).not.toHaveBeenCalled();
        expect(fx.queries).toEqual([]);
      },
    );
  });
});
