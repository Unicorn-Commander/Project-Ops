import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { MinioService, resolveMinioCredentials } from './minio.service';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { ObjectStorageNotConfiguredException } from './object-storage.exception';

/**
 * PO-SEAT-3: a deployment WITHOUT object storage must answer 503 with the
 * stable code OBJECT_STORAGE_NOT_CONFIGURED and a plain sentence — never a
 * generic 500. The MinIO client is built from no credentials (as on a
 * self-host without storage); no network is touched.
 */

const STORAGE_OFF = {
  code: 'OBJECT_STORAGE_NOT_CONFIGURED',
  message: 'Document storage is not configured on this instance.',
};

// Production with NO credentials: the client's minioadmin defaults are a
// well-known public credential there, so storage counts as OFF and every object
// op refuses with the stable 503 (same rule that builds the client itself).
const STORAGE_OFF_CONFIG = {
  get: (k: string, d?: string) =>
    k === 'MINIO_ENDPOINT' ? '127.0.0.1' : k === 'NODE_ENV' ? 'production' : d,
};

// A development stack that relies on the client's minioadmin defaults (no keys
// set) must keep working: outside production those defaults are accepted.
const DEV_DEFAULTS_CONFIG = {
  get: (k: string, d?: string) =>
    k === 'MINIO_ENDPOINT' ? '127.0.0.1' : k === 'NODE_ENV' ? 'development' : d,
};

describe('MinioService: storage not configured refuses with the stable 503', () => {
  const service = new MinioService(STORAGE_OFF_CONFIG as any);

  it('reports not-configured', () => {
    expect(service.isConfigured()).toBe(false);
  });

  it('assertConfiguredOrThrow throws the stable 503 exception', () => {
    expect(() => service.assertConfiguredOrThrow()).toThrow(ObjectStorageNotConfiguredException);
    try {
      service.assertConfiguredOrThrow();
    } catch (e) {
      const ex = e as any;
      expect(ex.status).toBe(503);
      expect(ex.code).toBe(STORAGE_OFF.code);
      expect(ex.getResponse()).toMatchObject(STORAGE_OFF);
    }
  });

  it('every object op refuses before any client call', async () => {
    await expect(service.getPresignedUploadPost('k', 10, 60)).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
    await expect(service.getPresignedDownloadUrl('k')).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
    await expect(service.uploadObject('k', Buffer.from('x'))).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
    await expect(service.getObjectStream('k')).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
    await expect(service.getObjectStat('k')).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
    await expect(service.deleteObject('k')).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
  });

  it('a configured deployment still passes the check', () => {
    const configured = new MinioService({
      get: (k: string, d?: string) =>
        k === 'MINIO_ENDPOINT'
          ? '127.0.0.1'
          : k === 'MINIO_ACCESS_KEY' || k === 'MINIO_SECRET_KEY'
            ? 'test-credential'
            : d,
    } as any);
    expect(configured.isConfigured()).toBe(true);
    expect(() => configured.assertConfiguredOrThrow()).not.toThrow();
  });
});

describe('MinioService: one rule for client build and configured flag (R2-4)', () => {
  it('resolveMinioCredentials falls back to the minioadmin default the client uses', () => {
    const dev = resolveMinioCredentials(undefined, undefined, false);
    expect(dev.accessKey).toBe('minioadmin');
    expect(dev.secretKey).toBe('minioadmin');
    expect(dev.configured).toBe(true);

    const prod = resolveMinioCredentials(undefined, undefined, true);
    expect(prod.accessKey).toBeUndefined();
    expect(prod.secretKey).toBeUndefined();
    expect(prod.configured).toBe(false);

    const prodKeys = resolveMinioCredentials('ak', 'sk', true);
    expect(prodKeys.accessKey).toBe('ak');
    expect(prodKeys.secretKey).toBe('sk');
    expect(prodKeys.configured).toBe(true);
  });

  it('R3-2: an EMPTY-string key counts as not set: no minioadmin default in production', () => {
    const prodEmpty = resolveMinioCredentials('', '   ', true);
    expect(prodEmpty.accessKey).toBeUndefined();
    expect(prodEmpty.secretKey).toBeUndefined();
    expect(prodEmpty.configured).toBe(false);

    // Dev keeps the client's minioadmin default even for empty strings.
    const devEmpty = resolveMinioCredentials('', '', false);
    expect(devEmpty.accessKey).toBe('minioadmin');
    expect(devEmpty.secretKey).toBe('minioadmin');
    expect(devEmpty.configured).toBe(true);
  });

  it('development defaults (no keys) are configured: uploads are not refused', () => {
    const dev = new MinioService(DEV_DEFAULTS_CONFIG as any);
    expect(dev.isConfigured()).toBe(true);
    expect(() => dev.assertConfiguredOrThrow()).not.toThrow();
  });

  it('production with no keys is not configured: refuses with the stable 503', async () => {
    const prod = new MinioService(STORAGE_OFF_CONFIG as any);
    expect(prod.isConfigured()).toBe(false);
    await expect(prod.getPresignedUploadPost('k', 10, 60)).rejects.toMatchObject({
      status: 503,
      code: STORAGE_OFF.code,
    });
  });
});

describe('Documents HTTP: storage-off answers 503 + stable code (PO-SEAT-3)', () => {
  let app: INestApplication;
  let minio: MinioService;
  const serviceStub = {
    generatePresignedUploadUrl: async (
      ws: string,
      user: any,
      projectId: string | undefined,
      fileName: string,
      fileSize: number,
    ) => {
      // Mirror the service's refusal order: refuse guests, then storage.
      // With storage off the 503 wins; the stub delegates to the real check.
      minio.assertConfiguredOrThrow();
      return {
        uploadUrl: 'https://minio.example.com/b',
        uploadMethod: 'POST',
        uploadFields: {},
        documentId: 'd1',
        s3Key: `documents/${ws}/${fileName}`,
        fileSize,
      };
    },
    confirmUpload: async () => {
      minio.assertConfiguredOrThrow();
      return {};
    },
    generatePresignedDownloadUrl: async () => {
      minio.assertConfiguredOrThrow();
      return 'https://minio.example.com/x';
    },
    downloadFileProxy: async () => {
      minio.assertConfiguredOrThrow();
      throw new Error('unreachable');
    },
  };

  beforeAll(async () => {
    minio = new MinioService(STORAGE_OFF_CONFIG as any);
    const mod = await Test.createTestingModule({
      controllers: [DocumentsController],
      providers: [
        { provide: DocumentsService, useValue: serviceStub },
        { provide: MinioService, useValue: minio },
        {
          provide: WorkspaceContextService,
          useValue: { resolveFederationDelegation: async () => ({ kind: 'none' }) },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u-staff', role: 'STAFF' };
      req.workspaceId = 'ws-a';
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());

  it('POST /documents/generate-upload-url is 503 with the stable code', async () => {
    const res = await request(app.getHttpServer())
      .post('/documents/generate-upload-url')
      .send({ fileName: 'x.pdf', fileSize: 10 })
      .expect(503);
    expect(res.body.code).toBe(STORAGE_OFF.code);
    expect(res.body.message).toBe(STORAGE_OFF.message);
  });

  it('POST /documents/confirm-upload is 503 with the stable code', async () => {
    const res = await request(app.getHttpServer())
      .post('/documents/confirm-upload')
      .send({
        projectId: 'p1',
        fileName: 'x.pdf',
        fileSize: 10,
        storagePath: 'documents/ws-a/x.pdf',
      })
      .expect(503);
    expect(res.body.code).toBe(STORAGE_OFF.code);
  });

  it('GET /documents/:id/download-url is 503 with the stable code', async () => {
    const res = await request(app.getHttpServer()).get('/documents/d1/download-url').expect(503);
    expect(res.body.code).toBe(STORAGE_OFF.code);
    expect(res.body.message).toBe(STORAGE_OFF.message);
  });

  it('GET /documents/:id/view is 503 with the stable code', async () => {
    const res = await request(app.getHttpServer()).get('/documents/d1/view').expect(503);
    expect(res.body.code).toBe(STORAGE_OFF.code);
  });

  it('GET /documents/:id/download is 503 with the stable code', async () => {
    const res = await request(app.getHttpServer()).get('/documents/d1/download').expect(503);
    expect(res.body.code).toBe(STORAGE_OFF.code);
  });
});
