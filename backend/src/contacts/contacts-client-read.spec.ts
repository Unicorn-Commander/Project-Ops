import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';

/**
 * PO-CLIENT-READ-1: a portal CLIENT (external customer) must not read the
 * workspace CRM or any contact billing summary. The client portal makes no
 * /contacts call (it uses /client-portal/*), so every contacts read is closed.
 */
describe('ContactsController reads over HTTP: CLIENT boundary', () => {
  let app: INestApplication;
  const service = {
    findAll: jest.fn(() => ({ contacts: [{ email: 'other.customer@example.com' }], total: 1 })),
    getContactStats: jest.fn(() => ({ total: 1 })),
    findOne: jest.fn(() => ({ id: 'c1' })),
    findContactProjects: jest.fn(() => ({ projects: [], total: 0 })),
    getContactBillingSummary: jest.fn(() => ({ billed: 100 })),
  };
  const reads = [
    '/contacts',
    '/contacts/stats',
    '/contacts/c1',
    '/contacts/c1/projects',
    '/contacts/c1/billing',
  ];

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [ContactsController],
      providers: [{ provide: ContactsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'fixture', role: req.headers['x-test-role'] || 'CLIENT' };
      req.workspaceId = 'fixture-ws';
      next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it.each(reads)('403s a CLIENT on GET %s and never reaches the service', async (path) => {
    const res = await request(app.getHttpServer()).get(path).expect(403);
    expect(JSON.stringify(res.body)).not.toContain('other.customer');
    Object.values(service).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });

  it.each(['STAFF', 'MANAGER', 'ADMIN'])('still serves %s on every contacts read', async (role) => {
    for (const path of reads) {
      await request(app.getHttpServer()).get(path).set('x-test-role', role).expect(200);
    }
  });
});
