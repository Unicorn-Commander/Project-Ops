import { BadRequestException, Logger } from '@nestjs/common';
import {
  EmailService,
  EMAIL_SEND_FAILED,
  SMTP_HOST_REFUSED,
  smtpFailureClass,
} from './email.service';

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
      {
        code: 'EAUTH',
        message:
          'Invalid login: 535 5.7.8 Username and password not accepted for mailer@smtp.internal.example.com',
      },
      'auth_failed',
    ],
    [
      {
        code: 'ESOCKET',
        message: 'connect ECONNREFUSED 10.20.30.40:587 (smtp.internal.example.com)',
      },
      'connect_failed',
    ],
    [
      {
        code: 'ETIMEDOUT',
        message: 'Greeting never received from 10.20.30.40 (smtp.internal.example.com)',
      },
      'timeout',
    ],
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
    // The operator gets the detail in the log, redacted through redactError():
    // one string argument (the pre-redaction object is never logged), the
    // SMTP reply code stays, and the redactor ran (diagnostic code appended).
    expect(logged.mock.calls.length).toBe(1);
    expect(logged.mock.calls[0].length).toBe(1);
    const loggedLine = logged.mock.calls[0].join(' ');
    expect(loggedLine).toContain('Error:');
    expect(loggedLine).toContain(`code=${shape.code}`);
    expect(loggedLine).toContain('internal.example');
  });

  it('classifies by code, never by echoing text', () => {
    expect(smtpFailureClass(undefined)).toBe('connect_failed');
    expect(smtpFailureClass('boom')).toBe('connect_failed');
  });
});

describe('EmailService send paths (PO-SMTP-1: fixed failure text, detail in log only)', () => {
  const RELAY_HOST = 'mx1.internal.example.com';
  const ACCOUNT = 'mailer.internal';
  // A real auth failure: the relay echoes the account AND the password in the
  // reply, the way nodemailer surfaces it. The host/account stay visible to
  // the operator (not secrets); the password param must be redacted.
  const leakyError = () =>
    Object.assign(
      new Error(
        `Invalid login: 535 5.7.8 Username and password not accepted for ${ACCOUNT}@${RELAY_HOST}`,
      ),
      { code: 'EAUTH' },
    );

  const SEND_PATHS: Array<[string, () => Promise<{ success: boolean; message: string }>]> = [
    [
      'sendInvitationEmail',
      () => service.sendInvitationEmail('ada@example.com', 'Ada', 'https://example.com/invite'),
    ],
    [
      'sendPasswordResetEmail',
      () => service.sendPasswordResetEmail('ada@example.com', 'Ada', 'https://example.com/reset'),
    ],
    [
      'sendProjectAssignedEmail',
      () =>
        service.sendProjectAssignedEmail(
          'ada@example.com',
          'Ada',
          'P-00001',
          'Demo',
          'carl@example.com',
          'https://example.com/projects/1',
        ),
    ],
    [
      'sendTaskReminderEmail',
      () =>
        service.sendTaskReminderEmail(
          'ada@example.com',
          'Ada',
          'Ship it',
          '2026-12-02',
          'P-00001',
          'https://example.com/tasks/1',
        ),
    ],
    [
      'sendTaskAssignedEmail',
      () =>
        service.sendTaskAssignedEmail(
          'ada@example.com',
          'Ada',
          'Ship it',
          'P-00001',
          'Demo',
          'carl@example.com',
          null,
          'https://example.com/tasks/1',
        ),
    ],
    [
      'sendDocumentUploadEmail',
      () =>
        service.sendDocumentUploadEmail(
          'ada@example.com',
          'Ada',
          'spec.pdf',
          'P-00001',
          'carl@example.com',
          'https://example.com/docs/1',
        ),
    ],
    [
      'sendProjectStatusUpdateEmail',
      () =>
        service.sendProjectStatusUpdateEmail(
          'ada@example.com',
          'Ada',
          'P-00001',
          'Demo',
          'NEW',
          'IN_PROGRESS',
          'carl@example.com',
          'https://example.com/projects/1',
        ),
    ],
    [
      'sendNotificationEmail',
      () =>
        service.sendNotificationEmail('ada@example.com', 'Ada', {
          subject: 'Hello',
          headline: 'Task assigned',
          body: 'A task was assigned to you.',
          url: 'https://example.com/tasks/1',
          cta: 'View task',
        }),
    ],
  ];

  let service: EmailService;

  beforeEach(() => {
    const prisma = { emailConfig: { findFirst: jest.fn().mockResolvedValue(null) } } as any;
    const config = {
      get: (key: string, fallback?: unknown) => (key === 'NODE_ENV' ? 'test' : fallback),
    } as any;
    service = new EmailService(prisma, config);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest
      .spyOn(service as any, 'createTransporter')
      .mockResolvedValue({ sendMail: jest.fn().mockRejectedValue(leakyError()) });
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(SEND_PATHS)(
    '%s returns the fixed text and hides the relay host and account',
    async (name, send) => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const result = await send();

      expect(result).toEqual({ success: false, message: EMAIL_SEND_FAILED });
      const surfaced = JSON.stringify(result);
      expect(surfaced).not.toContain(RELAY_HOST);
      expect(surfaced).not.toContain(ACCOUNT);
      // The operator gets the detail in the log, redacted through
      // redactError(): one line, no second argument (the pre-redaction
      // object is gone), relay host and account visible to the operator.
      expect(logged.mock.calls.length).toBe(1);
      expect(logged.mock.calls[0].length).toBe(1);
      const loggedLine = logged.mock.calls[0].join(' ');
      expect(loggedLine).toContain(RELAY_HOST);
      expect(loggedLine).toContain(ACCOUNT);
      // And the redactor actually ran: the diagnostic code is appended.
      expect(loggedLine).toContain('code=EAUTH');
    },
  );

  it('PO-SW-8: an SMTP fallback that cannot send returns success:false and the caller must see it', async () => {
    // The service already has a local SMTP transporter available (createTransporter succeeds)
    // but the relay refuses the message. The caller MUST receive success:false,
    // not a silent success or a thrown error.
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const result = await service.sendNotificationEmail('ada@example.com', 'Ada', {
      subject: 'Hello',
      headline: 'Task assigned',
      body: 'A task was assigned to you.',
      url: 'https://example.com/tasks/1',
      cta: 'View task',
    });

    expect(result).toEqual({ success: false, message: EMAIL_SEND_FAILED });
    expect(JSON.stringify(result)).not.toContain(RELAY_HOST);
    expect(JSON.stringify(result)).not.toContain(ACCOUNT);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe('EmailService SMTP host guard + socket timeout (F88)', () => {
  const realEnv = process.env.NODE_ENV;
  const realFlag = process.env.PO_ALLOW_LOOPBACK_TARGETS;
  const PUBLIC = { address: '93.184.216.34', family: 4 };
  const DNS: Record<string, { address: string; family: number }[]> = {
    'smtp.example.com': [PUBLIC],
    'relay.internal.example.com': [{ address: '10.20.30.40', family: 4 }],
    'mixed.example.com': [PUBLIC, { address: 'fd00::25', family: 6 }],
    localhost: [{ address: '127.0.0.1', family: 4 }],
  };

  function makeGuarded(
    stored: Record<string, unknown> | null = null,
    env: Record<string, unknown> = {},
  ) {
    const prisma = {
      emailConfig: {
        findFirst: jest.fn().mockResolvedValue(stored),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(async ({ data }: any) => ({ id: 'ec1', ...data })),
        update: jest.fn(async ({ data }: any) => ({ id: 'ec1', ...stored, ...data })),
      },
    } as any;
    // The config says "test" (ephemeral encryption key allowed); the host
    // guard reads process.env.PO_ALLOW_LOOPBACK_TARGETS, cleared below.
    const config = {
      get: (key: string, fallback?: unknown) =>
        key === 'NODE_ENV' ? 'test' : key in env ? env[key] : fallback,
    } as any;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const service = new EmailService(prisma, config);
    (service as any).lookup = async (host: string) => {
      if (!DNS[host]) throw new Error('ENOTFOUND');
      return DNS[host];
    };
    return { service, prisma };
  }

  const dto = (smtpHost: string) =>
    ({
      smtpHost,
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'mailer',
      smtpPassword: 'not-a-real-password',
      fromName: 'Ops',
      fromEmail: 'ops@example.com',
      isEnabled: true,
    }) as any;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    // PO-SSRF-1: the guard opens loopback on the flag, not on NODE_ENV.
    delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
  });
  afterEach(() => {
    process.env.NODE_ENV = realEnv;
    if (realFlag === undefined) delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
    else process.env.PO_ALLOW_LOOPBACK_TARGETS = realFlag;
    jest.restoreAllMocks();
  });

  const REFUSED = [
    '127.0.0.1',
    'localhost',
    '10.0.0.25',
    '169.254.169.254',
    '172.17.0.1',
    '::1',
    '::ffff:7f00:1',
    'relay.internal.example.com',
    'mixed.example.com',
    'nx.example.com',
  ];

  it.each(REFUSED)('saveConfig refuses host %s with the one fixed text', async (host) => {
    const { service, prisma } = makeGuarded();
    const err = await service.saveConfig(dto(host)).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(SMTP_HOST_REFUSED);
    expect(prisma.emailConfig.deleteMany).not.toHaveBeenCalled();
    expect(prisma.emailConfig.create).not.toHaveBeenCalled();
  });

  it.each(REFUSED)('updateConfig refuses host %s and writes nothing', async (host) => {
    const { service, prisma } = makeGuarded({ id: 'ec1', smtpHost: 'smtp.example.com' });
    const err = await service.updateConfig({ smtpHost: host } as any).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(SMTP_HOST_REFUSED);
    expect(prisma.emailConfig.update).not.toHaveBeenCalled();
  });

  it('saveConfig accepts a public host; updateConfig without a host is not re-checked', async () => {
    const { service, prisma } = makeGuarded({ id: 'ec1', smtpHost: 'smtp.example.com' });
    await expect(service.saveConfig(dto('smtp.example.com'))).resolves.toMatchObject({
      smtpHost: 'smtp.example.com',
      smtpPassword: '********',
    });
    await expect(service.updateConfig({ fromName: 'New' } as any)).resolves.toBeDefined();
    expect(prisma.emailConfig.update).toHaveBeenCalled();
  });

  it('updateConfig writes only the known fields and ignores extras (PO-MASS-4)', async () => {
    const { service, prisma } = makeGuarded({ id: 'ec1', smtpHost: 'smtp.example.com' });
    await expect(
      service.updateConfig({
        fromName: 'New',
        isEnabled: false,
        unknownField: 'should-not-be-written',
        id: 'hax',
        provider: 'hax',
      } as any),
    ).resolves.toBeDefined();

    expect(prisma.emailConfig.update).toHaveBeenCalledTimes(1);
    const data = prisma.emailConfig.update.mock.calls[0][0].data;
    expect(data).toEqual({ fromName: 'New', isEnabled: false });
  });

  it('the transport connects to the vetted address, keeps the name for TLS, and has socket timeouts', async () => {
    const { service } = makeGuarded();
    const stored = {
      id: 'ec1',
      isEnabled: true,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'mailer',
      smtpPassword: (service as any).encryptPassword('not-a-real-password'),
    };
    (service as any).prisma.emailConfig.findFirst.mockResolvedValue(stored);
    // Building a transport opens no socket; read back what it was built with.
    const transporter = await (service as any).createTransporter();
    expect(transporter).toBeTruthy();

    const options = transporter.options;
    expect(options.host).toBe(PUBLIC.address);
    expect(options.tls).toEqual({ servername: 'smtp.example.com' });
    expect(options.connectionTimeout).toBeGreaterThan(0);
    expect(options.greetingTimeout).toBeGreaterThan(0);
    expect(options.socketTimeout).toBeGreaterThan(0);
  });

  it('a stored host that now resolves to a private address gets no transport (re-check at send)', async () => {
    const { service } = makeGuarded();
    (service as any).prisma.emailConfig.findFirst.mockResolvedValue({
      id: 'ec1',
      isEnabled: true,
      smtpHost: 'relay.internal.example.com',
      smtpPort: 25,
      smtpSecure: false,
      smtpUser: 'mailer',
      smtpPassword: (service as any).encryptPassword('not-a-real-password'),
    });
    await expect((service as any).createTransporter()).resolves.toBeNull();
  });

  describe('env SMTP_HOST path (PO156-R2-P3-1)', () => {
    const env = (host: string) => ({
      SMTP_HOST: host,
      SMTP_USER: 'mailer',
      SMTP_PASSWORD: 'not-a-real-password',
    });

    it.each(REFUSED)('env host %s gets no transport', async (host) => {
      const { service } = makeGuarded(null, env(host));
      await expect((service as any).createTransporter()).resolves.toBeNull();
    });

    it('a public env host is pinned to the vetted address, keeps the name for TLS, and has socket timeouts', async () => {
      const { service } = makeGuarded(null, env('smtp.example.com'));
      const transporter = await (service as any).createTransporter();
      expect(transporter).toBeTruthy();
      const options = transporter.options;
      expect(options.host).toBe(PUBLIC.address);
      expect(options.tls).toEqual({ servername: 'smtp.example.com' });
      expect(options.port).toBe(587);
      expect(options.auth.user).toBe('mailer');
      expect(options.socketTimeout).toBeGreaterThan(0);
    });

    it('an env host that is a public IP literal is used as is (no servername)', async () => {
      const { service } = makeGuarded(null, env('93.184.216.34'));
      const transporter = await (service as any).createTransporter();
      expect(transporter.options.host).toBe('93.184.216.34');
      expect(transporter.options.tls).toBeUndefined();
    });
  });
});
