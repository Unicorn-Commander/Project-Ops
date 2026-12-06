import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { HttpHealthIndicator } from '@nestjs/terminus';
import { createRequire } from 'module';
import request from 'supertest';
import { SentryFilter } from '../common/filters/sentry.filter';
import { PrismaService } from '../prisma/prisma.service';

describe('HealthModule readiness through HTTP and the global exception filter', () => {
  let app: INestApplication;
  const prisma = { $queryRaw: jest.fn() };

  beforeAll(async () => {
    // VersionController reads package.json with require; give the ESM Jest
    // runtime a require rooted at that controller before importing the module.
    (globalThis as any).require ??= createRequire(
      new URL('./version.controller.ts', import.meta.url),
    );
    const { HealthModule } = await import('./health.module');
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), HealthModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(HttpHealthIndicator)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new SentryFilter(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => app.close());
  beforeEach(() => prisma.$queryRaw.mockReset());

  it('returns a fixed failure reason and component state on 503', async () => {
    prisma.$queryRaw.mockRejectedValue(new Error('driver detail from db.example.com'));
    const response = await request(app.getHttpServer()).get('/api/v1/health/ready');
    expect(response.status).toBe(503);
    expect(response.body.details.database).toMatchObject({
      status: 'down',
      message: 'query_failed',
    });
    expect(JSON.stringify(response.body)).not.toContain('db.example.com');
  });

  async function startStuckProbe() {
    let release!: () => void;
    const pending = new Promise((resolve) => {
      release = () => resolve([{ ok: 1 }]);
    });
    prisma.$queryRaw.mockReturnValue(pending);
    const first = request(app.getHttpServer())
      .get('/api/v1/health/ready')
      .then((r) => r);
    for (let i = 0; i < 100 && prisma.$queryRaw.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    return { first, release };
  }

  it('refuses a concurrent probe immediately while the first is stuck', async () => {
    const { first, release } = await startStuckProbe();
    const started = Date.now();
    const second = request(app.getHttpServer())
      .get('/api/v1/health/ready')
      .then((r) => r);
    const busy = await Promise.race([
      second,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 750)),
    ]);
    release();
    await Promise.all([first, second]);
    expect(busy?.status).toBe(503);
    expect(busy?.body.details.database).toMatchObject({ status: 'down', message: 'probe_busy' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('times out the whole stuck probe after two seconds', async () => {
    const { first, release } = await startStuckProbe();
    const timeout = await Promise.race([
      first,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2600)),
    ]);
    release();
    await first;
    expect(timeout?.status).toBe(503);
    expect(timeout?.body.details.database).toMatchObject({
      status: 'down',
      message: 'probe_timeout',
    });
  });
});
