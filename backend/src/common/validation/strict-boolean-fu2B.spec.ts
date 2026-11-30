import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { OrgType } from '@prisma/client';
import { OperatorCreateUserDto } from '../../users/dto/operator-create-user.dto';
import { CreateContactDto } from '../../contacts/dto/create-contact.dto';
import { UpdateWebhookDto } from '../../webhooks/dto/update-webhook.dto';
import { CreateEmailConfigDto } from '../../email/dto/email-config.dto';
import { CreateOrganizationDto } from '../../organizations/dto/create-organization.dto';
import { UpdatePreferencesDto } from '../../notifications/dto/update-preferences.dto';
import { QuoteLineDto } from '../../quotes/dto/quote-accepted.dto';
import { globalValidationPipeOptions } from '../http/validation-pipe-options';

/**
 * PO-VALPIPE-FU-2B: @StrictBoolean() on the remaining boolean DTO fields
 * (users, contacts, webhooks, email config, organizations, notifications,
 * quotes). The pipe is built from the SAME shared options main.ts installs
 * (common/http/validation-pipe-options.ts), so this is the production path.
 *
 * Every DTO below is a JSON request BODY DTO (ArgumentMetadata.type === 'body'),
 * so each uses @StrictBoolean() with NO options: a body must carry REAL
 * booleans. true/false pass; the string 'true' and any other non-boolean (e.g.
 * 'not-a-bool') is returned unchanged so @IsBoolean rejects it with a 400 that
 * names the field. (None of the FU-2B files is a query/multipart DTO, so no
 * field here takes { fromString: true }.)
 *
 * RED: remove the @StrictBoolean() decorators from these DTOs and the
 * 'not-a-bool' / string-'true' body cases flip to accepted (coerced to true by
 * enableImplicitConversion) -> this spec fails.
 */
describe('@StrictBoolean() on the FU-2B DTO fields under the production ValidationPipe', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);

  const run = (body: unknown, dto: new () => unknown) => {
    const meta: ArgumentMetadata = { type: 'body', metatype: dto, data: '' };
    return pipe.transform(body, meta);
  };

  const expect400 = async (body: unknown, dto: new () => unknown, field: string) => {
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
    expect(joined).toMatch(new RegExp(`${field} must be a boolean value`));
  };

  const expectPasses = async (
    body: unknown,
    dto: new () => unknown,
    field: string,
    expected: boolean,
  ) => {
    const out = (await run(body, dto)) as Record<string, unknown>;
    expect(out[field]).toBe(expected);
  };

  // One body DTO per module where possible. `base` carries the other required
  // fields so the only thing under test is the boolean.
  const cases: Array<{
    name: string;
    field: string;
    dto: new () => unknown;
    base: Record<string, unknown>;
  }> = [
    {
      name: 'OperatorCreateUserDto.isActive (users)',
      field: 'isActive',
      dto: OperatorCreateUserDto,
      base: {
        email: 'op@example.com',
        username: 'opuser',
        firstName: 'Op',
        lastName: 'U',
      },
    },
    {
      name: 'CreateContactDto.isActive (contacts)',
      field: 'isActive',
      dto: CreateContactDto,
      base: { firstName: 'John', lastName: 'Doe', email: 'john.doe@example.com' },
    },
    {
      name: 'UpdateWebhookDto.enabled (webhooks)',
      field: 'enabled',
      dto: UpdateWebhookDto,
      base: {},
    },
    {
      name: 'CreateEmailConfigDto.useTLS (email config)',
      field: 'useTLS',
      dto: CreateEmailConfigDto,
      base: {
        smtpHost: 'smtp.example.test',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'token',
        smtpPassword: 'secret',
        fromName: 'Ops',
        fromEmail: 'ops@example.test',
      },
    },
    {
      name: 'CreateOrganizationDto.portalAccessEnabled (organizations)',
      field: 'portalAccessEnabled',
      dto: CreateOrganizationDto,
      base: { name: 'Acme Corp', type: OrgType.BUSINESS },
    },
    {
      name: 'UpdatePreferencesDto.email (notifications)',
      field: 'email',
      dto: UpdatePreferencesDto,
      base: {},
    },
    {
      name: 'QuoteLineDto.selected (quotes)',
      field: 'selected',
      dto: QuoteLineDto,
      base: { kind: 'milestone', label: 'Milestone 1', position: 0 },
    },
  ];

  describe.each(cases)('$name', ({ field, dto, base }) => {
    it(`rejects 'not-a-bool' with 400 naming ${field}`, async () => {
      await expect400({ ...base, [field]: 'not-a-bool' }, dto, field);
    });

    it(`rejects the string 'true' with 400 (a body must carry a real boolean)`, async () => {
      await expect400({ ...base, [field]: 'true' }, dto, field);
    });

    it('accepts real booleans true and false', async () => {
      const wire: Array<[unknown, boolean]> = [
        [true, true],
        [false, false],
      ];
      for (const [value, expected] of wire) {
        await expectPasses({ ...base, [field]: value }, dto, field, expected);
      }
    });
  });
});
