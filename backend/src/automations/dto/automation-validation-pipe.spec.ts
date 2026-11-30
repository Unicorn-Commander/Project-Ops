import { ArgumentMetadata, type BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateAutomationRuleDto } from './create-automation-rule.dto';
import { UpdateAutomationRuleDto } from './update-automation-rule.dto';
import { globalValidationPipeOptions } from '../../common/http/validation-pipe-options';

/**
 * PO-VALPIPE-1 V1: run well-formed create/update automation bodies through a
 * ValidationPipe built with EXACTLY the options main.ts installs globally
 * (shared object, common/http/validation-pipe-options.ts), against the real
 * DTOs. This is the production path: if these 400, production cannot create
 * or update automation rules. The bodies are the same shapes the ISO-2
 * integration tests post (iso2-orgs-automations.integration.test.ts).
 */
describe('automation DTOs under the production ValidationPipe options', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);

  const run = (body: unknown, dto: new () => unknown) => {
    const meta: ArgumentMetadata = { type: 'body', metatype: dto, data: '' };
    return pipe.transform(body, meta);
  };

  type Wire = Record<string, unknown>;

  const createBody = (): Wire => ({
    name: 'ISO-2 A fresh rule',
    enabled: true,
    trigger: 'TASK_STATUS_CHANGED',
    conditions: [],
    actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
  });

  const updateBody = (): Wire => ({
    name: 'ISO-2 A scratch rule edited',
  });

  it('V1 evidence: a well-formed create body passes the production pipe', async () => {
    const dto = (await run(createBody(), CreateAutomationRuleDto)) as CreateAutomationRuleDto;
    expect(dto.name).toBe('ISO-2 A fresh rule');
    expect(dto.enabled).toBe(true);
    expect(dto.trigger).toBe('TASK_STATUS_CHANGED');
    expect(dto.conditions).toEqual([]);
    expect(dto.actions).toEqual([{ type: 'set_status', params: { status: 'IN_PROGRESS' } }]);
  });

  it('V1 evidence: a well-formed update body passes the production pipe', async () => {
    const dto = (await run(updateBody(), UpdateAutomationRuleDto)) as UpdateAutomationRuleDto;
    expect(dto.name).toBe('ISO-2 A scratch rule edited');
  });

  it('V1 evidence: a create body with conditions and a second action passes', async () => {
    const body = createBody();
    body.conditions = [{ field: 'priority', op: 'eq', value: 'URGENT' }];
    body.actions = [
      { type: 'set_status', params: { status: 'IN_PROGRESS' } },
      { type: 'add_comment', params: { text: 'moved to in progress' } },
    ];
    const dto = (await run(body, CreateAutomationRuleDto)) as CreateAutomationRuleDto;
    expect(dto.conditions).toEqual([{ field: 'priority', op: 'eq', value: 'URGENT' }]);
    expect(dto.actions).toHaveLength(2);
  });

  const messagesOf = (e: unknown) => {
    const m = (e as BadRequestException | undefined)?.message;
    return Array.isArray(m) ? m : [String(m)];
  };

  it('invalid create bodies still 400 under the production pipe', async () => {
    // actions[0] missing its type
    let body: Wire = createBody();
    body.actions = [{ params: { status: 'IN_PROGRESS' } }];
    await expect(run(body, CreateAutomationRuleDto)).rejects.toMatchObject({
      status: 400,
    });

    // actions[0] with an unknown type
    body = createBody();
    body.actions = [{ type: 'delete_everything', params: {} }];
    await expect(run(body, CreateAutomationRuleDto)).rejects.toThrow(/type must be one of/);

    // actions is an empty array
    body = createBody();
    body.actions = [];
    await expect(run(body, CreateAutomationRuleDto)).rejects.toThrow(/non-empty/);

    // conditions with a bad op
    body = createBody();
    body.conditions = [{ field: 'priority', op: 'bogus', value: 'URGENT' }];
    await expect(run(body, CreateAutomationRuleDto)).rejects.toThrow(/op must be one of/);

    // an unknown top-level key is rejected by forbidNonWhitelisted
    body = { ...createBody(), surprise: true };
    await expect(run(body, CreateAutomationRuleDto)).rejects.toThrow();

    // bad trigger enum
    body = createBody();
    body.trigger = 'NOT_A_TRIGGER';
    await expect(run(body, CreateAutomationRuleDto)).rejects.toThrow();
  });

  it('invalid update bodies still 400 under the production pipe', async () => {
    let body: Wire = { actions: [{ type: 'assign_task', params: {} }] };
    let e: unknown;
    try {
      await run(body, UpdateAutomationRuleDto);
    } catch (err) {
      e = err;
    }
    expect(e).toBeDefined();
    expect(messagesOf(e).join(' ')).toMatch(/userId/);

    body = { conditions: [{ field: '', op: 'eq', value: 1 }] };
    await expect(run(body, UpdateAutomationRuleDto)).rejects.toThrow(/non-empty string/);

    body = { enabled: 'not-a-bool' };
    await expect(run(body, UpdateAutomationRuleDto)).rejects.toThrow();
  });
});
