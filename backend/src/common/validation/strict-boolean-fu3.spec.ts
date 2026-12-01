import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { InviteClientDto } from '../../contacts/dto/invite-client.dto';
import { CreateEmailConfigDto } from '../../email/dto/email-config.dto';
import { globalValidationPipeOptions } from '../http/validation-pipe-options';

/**
 * PO-VALPIPE-FU-1 (tail): the last @IsBoolean DTO fields the FU-1/FU-2A/FU-2B
 * sweeps left open, run through the SAME shared production pipe options
 * main.ts installs (common/http/validation-pipe-options.ts).
 *
 *  - InviteClientDto.sendEmail: a plain body boolean, now @StrictBoolean().
 *    A body must carry a REAL boolean: 'not-a-bool' and the string 'true'
 *    are returned unchanged so @IsBoolean rejects them with a 400.
 *  - CreateEmailConfigDto.smtpSecure / isEnabled: these keep their alias
 *    @Transform (smtpSecure <- useTLS, isEnabled <- enabled). Under
 *    enableImplicitConversion the alias transform runs only when its own
 *    key is present (class-transformer skips transforms for absent keys),
 *    and it reads the RAW wire value, so a present non-boolean reaches
 *    @IsBoolean unchanged instead of being coerced to true (the FU-1 bug).
 *    Pinned here so a future rewrite of the alias into a truthiness
 *    coercion fails this spec.
 *
 * RED: drop @StrictBoolean() from sendEmail, or make the email alias
 * transform coerce (e.g. `return Boolean(...)`), and the 'not-a-bool'
 * cases flip to accepted -> this spec fails.
 */
describe('@StrictBoolean() on the FU-1 tail fields under the production ValidationPipe', () => {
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

  describe('InviteClientDto.sendEmail (contacts)', () => {
    it("rejects 'not-a-bool' with 400 naming sendEmail", async () => {
      await expect400({ sendEmail: 'not-a-bool' }, InviteClientDto, 'sendEmail');
    });

    it("rejects the string 'true' with 400 (a body must carry a real boolean)", async () => {
      await expect400({ sendEmail: 'true' }, InviteClientDto, 'sendEmail');
    });

    it('accepts real booleans true and false', async () => {
      for (const value of [true, false]) {
        const out = (await run({ sendEmail: value }, InviteClientDto)) as InviteClientDto;
        expect(out.sendEmail).toBe(value);
      }
    });
  });

  // smtpSecure is required and its alias transform only runs when the key is
  // present, so every body here carries a real boolean smtpSecure unless the
  // boolean under test IS smtpSecure.
  const emailBase = (): Record<string, unknown> => ({
    smtpHost: 'smtp.example.test',
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: 'token',
    smtpPassword: 'secret',
    fromName: 'Ops',
    fromEmail: 'ops@example.test',
  });

  describe('CreateEmailConfigDto.smtpSecure (email config, alias transform)', () => {
    const bare = (): Record<string, unknown> => {
      const base = emailBase();
      delete base.smtpSecure;
      return base;
    };

    it("rejects 'not-a-bool' with 400 naming smtpSecure", async () => {
      await expect400({ ...bare(), smtpSecure: 'not-a-bool' }, CreateEmailConfigDto, 'smtpSecure');
    });

    it("rejects the string 'true' with 400 naming smtpSecure", async () => {
      await expect400({ ...bare(), smtpSecure: 'true' }, CreateEmailConfigDto, 'smtpSecure');
    });

    it('accepts real booleans true and false', async () => {
      for (const value of [true, false]) {
        const out = (await run(
          { ...bare(), smtpSecure: value },
          CreateEmailConfigDto,
        )) as CreateEmailConfigDto;
        expect(out.smtpSecure).toBe(value);
      }
    });

    it("still rejects useTLS: 'not-a-bool' with 400 naming useTLS", async () => {
      await expect400({ ...emailBase(), useTLS: 'not-a-bool' }, CreateEmailConfigDto, 'useTLS');
    });
  });

  describe('CreateEmailConfigDto.isEnabled (email config, alias transform)', () => {
    it("rejects 'not-a-bool' with 400 naming isEnabled", async () => {
      await expect400(
        { ...emailBase(), isEnabled: 'not-a-bool' },
        CreateEmailConfigDto,
        'isEnabled',
      );
    });

    it('accepts real booleans true and false', async () => {
      for (const value of [true, false]) {
        const out = (await run(
          { ...emailBase(), isEnabled: value },
          CreateEmailConfigDto,
        )) as CreateEmailConfigDto;
        expect(out.isEnabled).toBe(value);
      }
    });
  });
});
