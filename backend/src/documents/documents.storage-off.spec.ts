import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { MinioService } from './minio.service';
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

// An endpoint is always present in the self-host compose file; the UNSET
// credential is what marks storage as "off" (same rule as the /health check).
const STORAGE_OFF_CONFIG = {
  get: (k: string, d?: string) => (k === 'MINIO_ENDPOINT' ? '127.0.0.1' : d),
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
