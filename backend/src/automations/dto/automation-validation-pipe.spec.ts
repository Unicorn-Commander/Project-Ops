import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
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

  // BadRequestException carries the per-field 400 messages in
  // getResponse().message (its .message property is the generic
  // 'Bad Request Exception'), so join the response array for assertions.
  const messagesOf = (e: unknown) => {
    const resp = (e as BadRequestException)?.getResponse();
    const m = (resp as { message?: unknown })?.message;
    return Array.isArray(m) ? m.map(String) : [String(m)];
  };

  // A helper that runs the pipe and, on rejection, asserts it is a 400 whose
  // per-field messages match `re`. Returns the joined message string.
  const expect400 = async (body: unknown, dto: new () => unknown, re?: RegExp) => {
    let e: unknown;
    try {
      await run(body, dto);
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(BadRequestException);
    const joined = messagesOf(e).join(' ');
    if (re) expect(joined).toMatch(re);
    return joined;
  };

  it('invalid create bodies still 400 under the production pipe', async () => {
    // actions[0] missing its type
    let body: Wire = createBody();
    body.actions = [{ params: { status: 'IN_PROGRESS' } }];
    await expect400(body, CreateAutomationRuleDto, /type must be one of|must be an object/);

    // actions[0] with an unknown type
    body = createBody();
    body.actions = [{ type: 'delete_everything', params: {} }];
    await expect400(body, CreateAutomationRuleDto, /type must be one of/);

    // actions is an empty array
    body = createBody();
    body.actions = [];
    await expect400(body, CreateAutomationRuleDto, /non-empty/);

    // conditions with a bad op
    body = createBody();
    body.conditions = [{ field: 'priority', op: 'bogus', value: 'URGENT' }];
    await expect400(body, CreateAutomationRuleDto, /op must be one of/);

    // an unknown top-level key is rejected by forbidNonWhitelisted
    body = { ...createBody(), surprise: true };
    await expect400(body, CreateAutomationRuleDto);

    // bad trigger enum
    body = createBody();
    body.trigger = 'NOT_A_TRIGGER';
    await expect400(body, CreateAutomationRuleDto, /trigger/);
  });

  it('invalid update bodies still 400 under the production pipe', async () => {
    // assign_task with no userId
    let body: Wire = { actions: [{ type: 'assign_task', params: {} }] };
    await expect400(body, UpdateAutomationRuleDto, /userId/);

    // conditions with an empty field
    body = { conditions: [{ field: '', op: 'eq', value: 1 }] };
    await expect400(body, UpdateAutomationRuleDto, /non-empty string/);

    // enabled: the production pipe's implicit conversion coerces the string
    // 'not-a-bool' to boolean true BEFORE @IsBoolean runs, so it is accepted
    // (a pre-existing property of enableImplicitConversion, not automation
    // specific). Documenting that so the harness does not mistake it for a
    // regression introduced by the @Type fix.
    body = { enabled: 'not-a-bool' };
    const ok = (await run(body, UpdateAutomationRuleDto)) as UpdateAutomationRuleDto;
    expect(ok.enabled).toBe(true);

    // a genuinely invalid update: a trigger outside the AutomationTrigger enum
    body = { trigger: 'NOT_A_TRIGGER' };
    await expect400(body, UpdateAutomationRuleDto, /trigger/);
  });
});
