import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, HttpAdapterHost, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { HttpHealthIndicator, TerminusModule } from '@nestjs/terminus';
import request from 'supertest';
import { SentryFilter } from '../common/filters/sentry.filter';
import { PrismaService } from '../prisma/prisma.service';
import { HealthController } from './health.controller';
import { IntegrationsHealthService } from './integrations.health';
import { PrismaHealthIndicator } from './prisma.health';

@Injectable()
class MetadataAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    if (context.switchToHttp().getRequest().headers.authorization === 'Bearer signed-in-example') {
      return true;
    }
    throw new UnauthorizedException();
  }
}

describe('integrations dashboard authentication', () => {
  let app: INestApplication;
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
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: IntegrationsHealthService, useValue: { check: () => report } },
        { provide: APP_GUARD, useClass: MetadataAuthGuard },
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
      .set('Authorization', 'Bearer signed-in-example');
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
              .set('Authorization', 'Bearer signed-in-example')
          : await request(app.getHttpServer())
              .get(path)
              .set('Authorization', 'Bearer signed-in-example');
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
