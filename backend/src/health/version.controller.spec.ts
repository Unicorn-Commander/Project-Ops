/**
 * PO-VERSION-ANON-1: GET /version is @Public, so everything it answers is
 * anonymous-readable. It must keep the build identity (commit stays exactly
 * as-is — release tooling reads it) but must NOT leak the environment name,
 * the Node version or the process uptime.
 */
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { createRequire } from 'module';
import request from 'supertest';

describe('GET /version (anonymous, PO-VERSION-ANON-1)', () => {
  let app: INestApplication;
  const saved = { ...process.env };

  beforeAll(async () => {
    process.env.BUILD_COMMIT = 'deadbeefcafe0000000000000000000000000000';
    process.env.NODE_ENV = 'production';
    // VersionController reads package.json with require; give the ESM Jest
    // runtime a require rooted at that controller before importing it
    // (same shim as readiness.e2e.spec.ts).
    (globalThis as any).require ??= createRequire(
      new URL('./version.controller.ts', import.meta.url),
    );
    const { VersionController } = await import('./version.controller');
    const mod = await Test.createTestingModule({
      controllers: [VersionController],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    process.env = saved;
  });

  it('answers the commit but none of environment, node version or uptime', async () => {
    const res = await request(app.getHttpServer()).get('/version').expect(200);

    // Build identity keeps shipping (release tooling reads commit).
    expect(res.body.commit).toBe('deadbeefcafe0000000000000000000000000000');
    expect(res.body.service).toBe('project-ops-backend');
    expect(typeof res.body.version).toBe('string');

    // Reconnaissance fields are gone from the anonymous answer.
    expect(res.body).not.toHaveProperty('environment');
    expect(res.body).not.toHaveProperty('node');
    expect(res.body).not.toHaveProperty('uptimeSeconds');
  });
});
