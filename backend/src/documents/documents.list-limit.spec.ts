import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { MAX_PAGE_SIZE } from '../common/pagination/clamp';

/**
 * F92-16: GET /documents took the user-given `limit` straight into Prisma's
 * `take`. Now clamped with clampLimit like the sibling controllers, so an
 * over-cap page size is served as a MAX_PAGE_SIZE page, not the table.
 */
describe('GET /documents limit clamp (F92-16)', () => {
  let app: INestApplication;
  let lastArgs: { skip?: number; take?: number } | undefined;

  beforeAll(async () => {
    const service = {
      findAll: jest.fn(async (_ws: string, _user: any, args: any) => {
        lastArgs = args;
        return { documents: [], total: 0 };
      }),
    };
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

  it('an over-cap limit is clamped to MAX_PAGE_SIZE, not passed through', async () => {
    const res = await request(app.getHttpServer()).get('/documents?limit=100000').expect(200);
    expect(lastArgs?.take).toBe(MAX_PAGE_SIZE);
    expect(res.body.meta.limit).toBe(MAX_PAGE_SIZE);
  });

  it('a normal limit passes through', async () => {
    const res = await request(app.getHttpServer()).get('/documents?limit=5').expect(200);
    expect(lastArgs?.take).toBe(5);
    expect(res.body.meta.limit).toBe(5);
  });
});
