import { Logger } from '@nestjs/common';
import * as Minio from 'minio';
import { IntegrationsHealthService } from './integrations.health';

/**
 * Task 865419ec H1: GET /health/integrations is @Public(). A Prisma $queryRaw
 * or MinIO bucketExists failure must NOT echo its raw message (which can embed
 * the DATABASE_URL password or a presigned URL signature) to the caller — only
 * a fixed reason word goes out; the full message goes to the log redacted.
 */

function makeService(env: Record<string, string> = {}) {
  const config = { get: (k: string) => env[k] } as any;
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]) } as any;
  const service = new IntegrationsHealthService(config, prisma);
  const warn = jest
    .spyOn((service as any).logger as Logger, 'warn')
    .mockImplementation(() => undefined);
  return { service, prisma, warn };
}

describe('IntegrationsHealthService: public body never leaks secrets (H1)', () => {
  it('database down: body has a fixed reason word, no DSN password; log is redacted', async () => {
    const { service, prisma, warn } = makeService();
    prisma.$queryRaw.mockRejectedValue(
      new Error('connect postgresql://u:REMOVED@db:5432/x refused'),
    );

    const report = await service.check();
    const db = report.integrations.database;

    expect(db.status).toBe('down');
    expect(db.detail).toBe('connect_failed');
    // The whole public body is secret-free.
    const body = JSON.stringify(report);
    expect(body).not.toContain('s3cret');
    expect(body).not.toContain('postgresql://');

    // The full message reached the log, but redacted.
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('database');
    expect(logged).not.toContain('s3cret');
  });

  it('classifies a timeout as the fixed word "timeout"', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockRejectedValue(new Error('connection timeout after 5000ms'));
    const report = await service.check();
    expect(report.integrations.database.detail).toBe('timeout');
  });

  it('classifies an auth failure as the fixed word "auth_failed"', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockRejectedValue(new Error('password authentication failed for user "app"'));
    const report = await service.check();
    expect(report.integrations.database.detail).toBe('auth_failed');
  });

  it('storage down: presigned-URL signature never reaches the body or the log', async () => {
    const { service, warn } = makeService({
      MINIO_ENDPOINT: 'minio.example.com',
      MINIO_ACCESS_KEY: 'ak',
      MINIO_SECRET_KEY: 'sk',
      MINIO_BUCKET_NAME: 'docs',
    });
    const spy = jest
      .spyOn(Minio.Client.prototype, 'bucketExists')
      .mockRejectedValue(
        new Error(
          'S3Error: SignatureDoesNotMatch https://minio.example.com/docs?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123',
        ),
      );

    const report = await service.check();
    const storage = report.integrations.storage;

    expect(storage.status).toBe('down');
    expect(storage.detail).toBe('auth_failed');
    const body = JSON.stringify(report);
    expect(body).not.toContain('deadbeef');
    expect(body).not.toContain('AKIA123');

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('deadbeef');
    expect(logged).not.toContain('AKIA123');

    spy.mockRestore();
  });
});

describe('IntegrationsHealthService: anonymous body names no config, host or bucket (F86)', () => {
  it('nothing configured: no variable name, no host, no bucket name', async () => {
    const { service } = makeService({ KEYCLOAK_URL: '', BRIGADE_URL: '' });
    const body = JSON.stringify(await service.check());
    expect(body).not.toMatch(/BRIGADE|MINIO|UC_REGISTRY|KEYCLOAK_|unset|project-ops-documents/);
  });

  it('configured but unreachable: only fixed words, no host or error text', async () => {
    const { service } = makeService({
      KEYCLOAK_URL: 'http://kc.internal.example.com:8080',
      KEYCLOAK_REALM: 'ops',
      BRIGADE_URL: 'http://brigade.internal.example.com',
      BRIGADE_API_KEY: 'k',
      UC_REGISTRY_URL: 'http://registry.internal.example.com',
    });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(
        new Error('getaddrinfo ENOTFOUND kc.internal.example.com 10.20.30.40'),
      ) as any;
    try {
      const report = await service.check();
      const body = JSON.stringify(report);
      expect(body).not.toMatch(/internal\.example|10\.20|ENOTFOUND|getaddrinfo/);
      for (const name of ['keycloak', 'brigade', 'registry'] as const) {
        expect(report.integrations[name]).toMatchObject({
          status: 'down',
          detail: 'connect_failed',
        });
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
