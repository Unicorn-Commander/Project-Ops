import { BadRequestException, Logger } from '@nestjs/common';
import { EmailService, smtpFailureClass } from './email.service';

function makeService() {
  const prisma = { emailConfig: { findFirst: jest.fn().mockResolvedValue(null) } } as any;
  const config = {
    get: (key: string, fallback?: unknown) => (key === 'NODE_ENV' ? 'test' : fallback),
  } as any;
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const service = new EmailService(prisma, config);
  return service;
}

describe('EmailService.sendTestEmail (F86: no SMTP text to the caller)', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [
      { code: 'EAUTH', message: '535 5.7.8 bad login for mailer@smtp.internal.example.com' },
      'auth_failed',
    ],
    [{ code: 'ESOCKET', message: 'connect ECONNREFUSED 10.20.30.40:587' }, 'connect_failed'],
    [{ code: 'ETIMEDOUT', message: 'Greeting never received from 10.20.30.40' }, 'timeout'],
    [{ code: 'EENVELOPE', message: '550 relay denied by mx1.internal.example.com' }, 'rejected'],
  ])('%j becomes the fixed word %s', async (shape, word) => {
    const service = makeService();
    const error = Object.assign(new Error(shape.message), { code: shape.code });
    jest.spyOn(service as any, 'createTransporter').mockResolvedValue({
      sendMail: jest.fn().mockRejectedValue(error),
    });
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const failure = await service.sendTestEmail('ada@example.com').catch((e) => e);

    expect(failure).toBeInstanceOf(BadRequestException);
    expect(failure.message).toBe(
      `Failed to send test email (${word}). Please check your SMTP settings.`,
    );
    expect(JSON.stringify(failure.getResponse())).not.toMatch(/10\.20|internal\.example|535|550/);
    // The detail is still available to the operator, in the log.
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(shape.message));
  });

  it('classifies by code, never by echoing text', () => {
    expect(smtpFailureClass(undefined)).toBe('connect_failed');
    expect(smtpFailureClass('boom')).toBe('connect_failed');
  });
});
