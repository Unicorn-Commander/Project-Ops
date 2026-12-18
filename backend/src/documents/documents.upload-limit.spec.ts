import 'reflect-metadata';

import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { MAX_FILE_SIZE } from './document-keys';

/** Task 4619fbbd D3: multer memory storage must stop at the size cap (413). */
describe('POST /documents/upload size limit (D3)', () => {
  let app: INestApplication;
  const service = { uploadFileProxy: jest.fn(async (_w, _u, file) => ({ size: file.size })) };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [DocumentsController],
      providers: [
        { provide: DocumentsService, useValue: service },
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

  it('rejects a file over the 100 MB cap with 413 before the service sees it', async () => {
    expect(MAX_FILE_SIZE).toBe(100 * 1024 * 1024);
    await request(app.getHttpServer())
      .post('/documents/upload')
      .attach('file', Buffer.alloc(MAX_FILE_SIZE + 1), 'big.pdf')
      .expect(413);
    expect(service.uploadFileProxy).not.toHaveBeenCalled();
  }, 60_000);

  it('accepts a file at the cap', async () => {
    const res = await request(app.getHttpServer())
      .post('/documents/upload')
      .attach('file', Buffer.alloc(MAX_FILE_SIZE, 1), 'small.pdf')
      .expect(201);
    expect(res.body.size).toBe(MAX_FILE_SIZE);
  }, 60_000);
});
