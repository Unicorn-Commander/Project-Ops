import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CustomFieldDefinition } from '@prisma/client';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { WorkspaceTxClient } from '../../../src/prisma/prisma.service';
import { roles, suite, workspaceFixture } from './rlsonly.harness';

suite.each(roles)('PO-RLSONLY-2A c: custom-field reads/writes as %s', (role) => {
  const fx = workspaceFixture(role);
  let service: CustomFieldsService;
  let a: CustomFieldDefinition;
  let b: CustomFieldDefinition;
  const audit = { log: jest.fn(async () => undefined) };

  // There is no public single-definition GET. Exercise the actual shared read
  // used by update/remove without adding a new API solely for this test.
  const read = (tx: WorkspaceTxClient, id: string, workspaceId: string) =>
    (
      service as unknown as {
        loadInTx(
          tx: WorkspaceTxClient,
          id: string,
          workspaceId: string,
        ): Promise<CustomFieldDefinition>;
      }
    ).loadInTx(tx, id, workspaceId);

  beforeEach(async () => {
    audit.log.mockClear();
    service = new CustomFieldsService(fx.prisma, fx.workspace, audit as any);
    const create = (workspaceId: string) =>
      fx.admin.customFieldDefinition.create({
        data: {
          workspaceId,
          entity: 'TASK',
          key: workspaceId === fx.wsA ? 'example_a' : 'example_b',
          label: 'Example field',
          type: 'TEXT',
          createdById: fx.user.id,
        },
      });
    a = await create(fx.wsA);
    b = await create(fx.wsB);
  });

  const call = (operation: 'read' | 'update' | 'remove', workspaceId: string, id: string) => {
    if (operation === 'read')
      return fx.prisma.withWorkspace(fx.wsA, fx.user.id, (tx) => read(tx, id, workspaceId));
    if (operation === 'update')
      return service.update(workspaceId, fx.user, id, { label: 'Changed by A' });
    return service.remove(workspaceId, fx.user, id);
  };

  it.each(['read', 'update', 'remove'] as const)(
    '%s refuses B with 404 and leaves B unchanged',
    async (operation) => {
      await expect(call(operation, fx.wsA, b.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(await fx.admin.customFieldDefinition.findUnique({ where: { id: b.id } })).toEqual(b);
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  describe.each(['read', 'update', 'remove'] as const)('%s', (operation) => {
    it.each([undefined, '', '   '])(
      'rejects workspace %p before any query',
      async (workspaceId) => {
        const run = jest.spyOn(fx.workspace, 'runForUser');
        const result =
          operation === 'read'
            ? read(fx.prisma, a.id, workspaceId as string)
            : call(operation, workspaceId as string, a.id);
        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        expect(run).not.toHaveBeenCalled();
        expect(fx.queries).toEqual([]);
        expect(audit.log).not.toHaveBeenCalled();
      },
    );
  });

  it.each(['update', 'remove'] as const)(
    '%s also fences a row moved to B after the read',
    async (operation) => {
      let moved: CustomFieldDefinition | undefined;
      fx.beforeWrite = async (params) => {
        if (params.model !== 'CustomFieldDefinition' || params.args.where.id !== a.id) return;
        moved = await fx.admin.customFieldDefinition.update({
          where: { id: a.id },
          data: { workspaceId: fx.wsB },
        });
      };
      // Match the response for the same id when it was already outside A.
      const missing = new NotFoundException(`Custom field with ID ${a.id} not found`);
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
      expect(await fx.admin.customFieldDefinition.findUnique({ where: { id: a.id } })).toEqual(
        moved,
      );
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it('reads, updates and removes A normally', async () => {
    await expect(call('read', fx.wsA, a.id)).resolves.toEqual(a);
    await expect(
      service.update(fx.wsA, fx.user, a.id, { label: 'A changed' }),
    ).resolves.toMatchObject({ id: a.id, label: 'A changed' });
    await service.remove(fx.wsA, fx.user, a.id);
    expect(await fx.admin.customFieldDefinition.findUnique({ where: { id: a.id } })).toBeNull();
    expect(await fx.admin.customFieldDefinition.findUnique({ where: { id: b.id } })).toEqual(b);
    expect(audit.log).toHaveBeenCalledTimes(2);
  });
});
