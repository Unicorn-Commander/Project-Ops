import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { isSelfSignupRequest, SelfSignupDisabledMiddleware } from './self-signup.middleware';

describe('isSelfSignupRequest', () => {
  it('matches only the open register and client-signup POSTs', () => {
    expect(isSelfSignupRequest('POST', '/api/v1/auth/register')).toBe(true);
    expect(isSelfSignupRequest('POST', '/api/v1/auth/client-signup/invite-token')).toBe(true);
    expect(isSelfSignupRequest('POST', '/api/v1/auth/client-signup')).toBe(true);
    expect(isSelfSignupRequest('GET', '/api/v1/auth/register')).toBe(false);
    expect(isSelfSignupRequest('POST', '/api/v1/auth/login')).toBe(false);
  });
});

describe('self sign-up flag', () => {
  const env: Record<string, string> = {};
  const auth = { clientSignup: jest.fn().mockResolvedValue({ access_token: 'tok' }) };
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
        SelfSignupDisabledMiddleware,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    const middleware = app.get(SelfSignupDisabledMiddleware);
    app.use((req, res, next) => middleware.use(req, res, next));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    for (const key of Object.keys(env)) delete env[key];
    auth.clientSignup.mockClear();
  });

  it('leaves client signup working and register absent while the flag is off', async () => {
    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/client-signup/invite-token')
      .send({ password: 'example-password', confirmPassword: 'example-password' });
    expect(signup.status).toBe(201);
    expect(auth.clientSignup).toHaveBeenCalledTimes(1);

    const register = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: 'ada@example.com' });
    expect(register.status).toBe(404);
    expect(String(register.body.message)).toMatch(/Cannot POST/);
  });

  it('returns 404 for the self sign-up routes when the flag is on', async () => {
    env.SELF_SIGNUP_DISABLED = 'true';
    const register = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: 'ada@example.com' });
    expect(register.status).toBe(404);
    expect(register.body.message).toBe('Not Found');

    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/client-signup/invite-token')
      .send({ password: 'example-password', confirmPassword: 'example-password' });
    expect(signup.status).toBe(404);

    const bodySignup = await request(app.getHttpServer()).post('/api/v1/auth/client-signup').send({
      token: 'invite-token',
      password: 'example-password',
      confirmPassword: 'example-password',
    });
    expect(bodySignup.status).toBe(404);
    expect(auth.clientSignup).not.toHaveBeenCalled();
  });
});
