/**
 * PO-TOK-URL: the client-portal invitation token must not reach the request
 * log line or the Sentry http.url tag. The signup sends the token in the POST
 * body; the deprecated path route is still redacted.
 */
import { INestApplication, LoggerService, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as Sentry from '@sentry/node';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoggingInterceptor } from '../common/interceptors/logging.interceptor';
import { SentryFilter } from '../common/filters/sentry.filter';

const scopeTags: Record<string, unknown>[] = [];
const INVITE_TOKEN = 'inv0a1b2c3d4e5f60718293a4b5c6d7e8f9';

describe('client signup keeps the invitation token out of logs (PO-TOK-URL)', () => {
  const auth = { clientSignup: jest.fn() };
  let app: INestApplication;
  let logged: string[] = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  const sink: LoggerService = { log: capture, error: capture, warn: capture };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: sink });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    app.useGlobalInterceptors(new LoggingInterceptor());
    app.useGlobalFilters(new SentryFilter(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    logged = [];
    scopeTags.length = 0;
    auth.clientSignup.mockReset();
    // Sentry is an ES module (its exports are read only), so record the tags
    // on the Scope prototype that withScope hands to the filter.
    jest.spyOn(Sentry.Scope.prototype, 'setTag').mockImplementation(function (
      this: Sentry.Scope,
      key: string,
      value: unknown,
    ) {
      scopeTags.push({ [key]: value });
      return this;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const body = { password: 'example-password', confirmPassword: 'example-password' };

  it('accepts the token in the body and logs a URL without it', async () => {
    auth.clientSignup.mockResolvedValue({ access_token: 'example-jwt' });
    const res = await request(app.getHttpServer())
      .post('/auth/client-signup')
      .send({ ...body, token: INVITE_TOKEN });
    expect(res.status).toBe(201);
    expect(auth.clientSignup).toHaveBeenCalledWith(INVITE_TOKEN, body);
    expect(logged.some((l) => l.includes('POST /auth/client-signup 201'))).toBe(true);
    expect(logged.join('\n')).not.toContain(INVITE_TOKEN);
  });

  it('keeps the token out of the log line and Sentry http.url on a 5xx', async () => {
    auth.clientSignup.mockRejectedValue(new Error('database unavailable'));
    const res = await request(app.getHttpServer())
      .post('/auth/client-signup')
      .send({ ...body, token: INVITE_TOKEN });
    expect(res.status).toBe(500);
    expect(scopeTags).toContainEqual({ 'http.url': '/auth/client-signup' });
    expect(logged.some((l) => l.includes('POST /auth/client-signup 500'))).toBe(true);
    expect(logged.join('\n')).not.toContain(INVITE_TOKEN);
  });

  it('redacts the token on the deprecated path route, log and Sentry alike', async () => {
    auth.clientSignup.mockRejectedValue(new Error('database unavailable'));
    const res = await request(app.getHttpServer())
      .post(`/auth/client-signup/${INVITE_TOKEN}`)
      .send(body);
    expect(res.status).toBe(500);
    expect(auth.clientSignup).toHaveBeenCalledWith(INVITE_TOKEN, body);
    expect(scopeTags).toContainEqual({ 'http.url': '/auth/client-signup/[REDACTED]' });
    expect(JSON.stringify(scopeTags)).not.toContain(INVITE_TOKEN);
    expect(logged.join('\n')).not.toContain(INVITE_TOKEN);
  });

  it('marks the deprecated path route with a Deprecation header (PO157-R2-B3-1b)', async () => {
    auth.clientSignup.mockResolvedValue({ access_token: 'example-jwt' });
    const ok = await request(app.getHttpServer())
      .post(`/auth/client-signup/${INVITE_TOKEN}`)
      .send(body);
    expect(ok.status).toBe(201);
    expect(ok.headers['deprecation']).toBe('true');

    auth.clientSignup.mockRejectedValue(new Error('database unavailable'));
    const failed = await request(app.getHttpServer())
      .post(`/auth/client-signup/${INVITE_TOKEN}`)
      .send(body);
    expect(failed.status).toBe(500);
    expect(failed.headers['deprecation']).toBe('true');

    const current = await request(app.getHttpServer())
      .post('/auth/client-signup')
      .send({ ...body, token: INVITE_TOKEN });
    expect(current.headers['deprecation']).toBeUndefined();
  });

  it('refuses a body without a token', async () => {
    const res = await request(app.getHttpServer()).post('/auth/client-signup').send(body);
    expect(res.status).toBe(400);
    expect(auth.clientSignup).not.toHaveBeenCalled();
  });
});
