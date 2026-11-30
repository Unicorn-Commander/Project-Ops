import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { UpdateAutomationRuleDto } from '../../automations/dto/update-automation-rule.dto';
import { SetBillableDto } from '../../agents/dto/set-billable.dto';
import { globalValidationPipeOptions } from '../http/validation-pipe-options';

/**
 * PO-VALPIPE-FU-1: @StrictBoolean() stops the global ValidationPipe's
 * enableImplicitConversion from coercing any non-empty string to boolean true
 * before @IsBoolean runs. The pipe is built from the SAME shared options
 * main.ts installs (common/http/validation-pipe-options.ts), so this is the
 * production path.
 *
 * Covered fields (both are JSON request BODY DTOs):
 *   - UpdateAutomationRuleDto.enabled (automation DTO)
 *   - SetBillableDto.billable         (the second body DTO)
 *
 * Contract (body): a JSON body must carry REAL booleans. true/false pass;
 * every string (including 'true'/'false'), number or other value is returned
 * unchanged so @IsBoolean rejects it with a 400. (The strings 'true'/'false'
 * are only accepted on query/multipart fields via @StrictBoolean({ fromString:
 * true }); see strict-boolean-fu2A.spec.ts.)
 */
describe('@StrictBoolean() under the production ValidationPipe options', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);

  const run = (body: unknown, dto: new () => unknown) => {
    const meta: ArgumentMetadata = { type: 'body', metatype: dto, data: '' };
    return pipe.transform(body, meta);
  };

  const expect400 = async (body: unknown, dto: new () => unknown, re?: RegExp) => {
    let e: unknown;
    try {
      await run(body, dto);
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(BadRequestException);
    const resp = (e as BadRequestException)?.getResponse();
    const m = (resp as { message?: unknown })?.message;
    const joined = (Array.isArray(m) ? m.map(String) : [String(m)]).join(' ');
    if (re) expect(joined).toMatch(re);
    return joined;
  };

  describe('UpdateAutomationRuleDto.enabled', () => {
    it('rejects a non-boolean string with 400 (was silently coerced to true)', async () => {
      await expect400(
        { enabled: 'not-a-bool' },
        UpdateAutomationRuleDto,
        /enabled must be a boolean value/,
      );
    });

    it('rejects the string "true" with 400 (a body must carry a real boolean)', async () => {
      await expect400(
        { enabled: 'true' },
        UpdateAutomationRuleDto,
        /enabled must be a boolean value/,
      );
    });

    it('accepts real booleans true and false', async () => {
      const cases: Array<[unknown, boolean]> = [
        [true, true],
        [false, false],
      ];
      for (const [wire, expected] of cases) {
        const dto = (await run(
          { enabled: wire },
          UpdateAutomationRuleDto,
        )) as UpdateAutomationRuleDto;
        expect(dto.enabled).toBe(expected);
      }
    });
  });

  describe('SetBillableDto.billable', () => {
    it('rejects a non-boolean string with 400', async () => {
      await expect400(
        { billable: 'not-a-bool' },
        SetBillableDto,
        /billable must be a boolean value/,
      );
    });

    it('rejects the string "true" with 400 (a body must carry a real boolean)', async () => {
      await expect400({ billable: 'true' }, SetBillableDto, /billable must be a boolean value/);
    });

    it('accepts real booleans true and false', async () => {
      const cases: Array<[unknown, boolean]> = [
        [true, true],
        [false, false],
      ];
      for (const [wire, expected] of cases) {
        const dto = (await run({ billable: wire }, SetBillableDto)) as SetBillableDto;
        expect(dto.billable).toBe(expected);
      }
    });
  });
});
