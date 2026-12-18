import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthService } from '../auth/auth.service';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';

// PO-DEAD-UPLOAD-410-1: the presigned upload/download routes (generate-upload-
// url, confirm-upload, :id/download-url) are retired. PO #274 moved every
// upload and download through the backend proxy, so each old route must answer
// 410 Gone naming its replacement, never a URL, and never touch storage or the
// database. Auth stays first: an anonymous caller gets 401, not 410.
//
// Real JwtAuthGuard + JwtStrategy (no live credentials: a synthetic HS256
// secret and a stubbed AuthService); the workspace membership guard is the
// pass-through the other documents HTTP specs use, because the 410 decision
// is the route's own and must not depend on tenancy.

const secret = 'synthetic-test-secret-not-a-live-credential';
const member = {
  id: 'u-staff',
  email: 'staff@example.com',
  isActive: true,
  role: 'STAFF',
};

const ROUTES = [
  {
    method: 'post' as const,
    path: '/documents/generate-upload-url',
    body: { projectId: 'p1', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf' },
    detail: 'use POST /documents/upload',
    service: 'generatePresignedUploadUrl',
  },
  {
    method: 'post' as const,
    path: '/documents/confirm-upload',
    body: {
      projectId: 'p1',
      fileName: 'a.pdf',
      fileSize: 10,
      mimeType: 'application/pdf',
      storagePath: 'documents/ws-a/a.pdf',
    },
    detail: 'use POST /documents/upload',
    service: 'confirmUpload',
  },
  {
    method: 'get' as const,
    path: '/documents/d1/download-url',
    body: undefined,
    detail: 'use GET /documents/:id/download',
    service: 'generatePresignedDownloadUrl',
  },
];

describe('retired presigned upload/download routes answer 410 Gone (PO-DEAD-UPLOAD-410-1)', () => {
  let app: INestApplication;
  const service = {
    generatePresignedUploadUrl: jest.fn(),
    confirmUpload: jest.fn(),
    generatePresignedDownloadUrl: jest.fn(),
  };
  const token = jwt.sign({ sub: member.id }, secret, { expiresIn: 60 });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [DocumentsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: DocumentsService, useValue: service },
        {
          provide: AuthService,
          useValue: { validateJwtPayload: jest.fn(async () => ({ ...member })) },
        },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => ({ JWT_SECRET: secret, BRIGADE_TRUSTED_ISSUERS: '' })[key],
          },
        },
      ],
    })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(ROUTES)(
    '$method $path by a signed-in member is 410 naming the replacement',
    async (route) => {
      const req = request(app.getHttpServer())
        [route.method](route.path)
        .set('Authorization', `Bearer ${token}`);
      const res =
        route.body === undefined ? await req.expect(410) : await req.send(route.body).expect(410);
      expect(res.body).toEqual({ error: 'gone', detail: route.detail });
      expect(JSON.stringify(res.body)).not.toContain('http');
      expect((service as Record<string, jest.Mock>)[route.service]).not.toHaveBeenCalled();
    },
  );

  it.each(ROUTES)('$method $path without a token is 401, not 410', async (route) => {
    const req =
      route.method === 'post'
        ? request(app.getHttpServer()).post(route.path).send(route.body)
        : request(app.getHttpServer()).get(route.path);
    await req.expect(401);
    expect((service as Record<string, jest.Mock>)[route.service]).not.toHaveBeenCalled();
  });
});
