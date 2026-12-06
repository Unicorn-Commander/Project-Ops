import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { HttpHealthIndicator, TerminusModule } from '@nestjs/terminus';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { SentryFilter } from '../common/filters/sentry.filter';
import { PrismaService } from '../prisma/prisma.service';
import { HealthController } from './health.controller';
import { IntegrationsHealthService } from './integrations.health';
import { PrismaHealthIndicator } from './prisma.health';

describe('integrations dashboard authentication', () => {
  let app: INestApplication;
  const localSecret = 'fictional-jwt-secret-for-integrations-tests';
  const signedInToken = jwt.sign({ sub: 'fictional-user' }, localSecret, { expiresIn: '5m' });
  const configValues: Record<string, string> = {
    JWT_SECRET: localSecret,
    BRIGADE_TRUSTED_ISSUERS: '',
  };
  const report = {
    status: 'healthy',
    integrations: {
      database: { status: 'ok' },
      keycloak: { status: 'not_configured' },
      brigade: { status: 'not_configured' },
      registry: { status: 'not_configured' },
      storage: { status: 'not_configured' },
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule],
      controllers: [HealthController],
      providers: [
        PrismaHealthIndicator,
        { provide: PrismaService, useValue: { $queryRaw: jest.fn() } },
        {
          provide: ConfigService,
          useValue: { get: (name: string) => configValues[name] },
        },
        {
          provide: AuthService,
          useValue: { validateJwtPayload: () => ({ id: 'fictional-user' }) },
        },
        JwtStrategy,
        { provide: IntegrationsHealthService, useValue: { check: () => report } },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
      ],
    })
      .overrideProvider(HttpHealthIndicator)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new SentryFilter(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => app.close());

  it('requires sign-in, then returns HTTP 200 and status rows', async () => {
    const path = '/api/v1/health/integrations';
    expect((await request(app.getHttpServer()).get(path)).status).toBe(401);
    expect((await request(app.getHttpServer()).get('/api/v1/health/live')).status).toBe(200);
    const signedIn = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', `Bearer ${signedInToken}`);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body).toEqual(report);
  });

  it.each(['HEAD /api/v1/health/integrations', 'GET /api/v1/health/integrations/'])(
    'requires sign-in for %s and serves signed-in callers',
    async (route) => {
      const [method, path] = route.split(' ');
      const anonymous =
        method === 'HEAD'
          ? await request(app.getHttpServer()).head(path)
          : await request(app.getHttpServer()).get(path);
      expect(anonymous.status).toBe(401);

      const signedIn =
        method === 'HEAD'
          ? await request(app.getHttpServer())
              .head(path)
              .set('Authorization', `Bearer ${signedInToken}`)
          : await request(app.getHttpServer())
              .get(path)
              .set('Authorization', `Bearer ${signedInToken}`);
      expect(signedIn.status).toBe(200);
      if (method === 'GET') expect(signedIn.body).toEqual(report);
    },
  );

  it('does not expose the report to an anonymous unrouted method', async () => {
    const response = await request(app.getHttpServer()).post('/api/v1/health/integrations');
    expect(response.status).toBe(404);
    expect(response.body).not.toHaveProperty('integrations');
  });
});
