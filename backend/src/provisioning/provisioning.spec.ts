import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';
import { SentryFilter } from '../common/filters/sentry.filter';
import { ProvisioningController } from './provisioning.controller';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisioningService } from './provisioning.service';

const SECRET = 'fictional-provisioning-secret';
const ORG = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const OTHER_WORKSPACE = '33333333-3333-4333-8333-333333333333';
const LEGACY_ORG = '44444444-4444-4444-8444-444444444444';

interface Row {
  id: string;
  orgId: string | null;
  slug: string;
  displayName: string;
  status: string;
  syncedAt?: Date;
}

function uniqueError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '5.8.0',
  });
}

function memoryPrisma() {
  const rows: Row[] = [];
  return {
    rows,
    workspace: {
      findUnique: async ({ where }: { where: { orgId?: string; id?: string; slug?: string } }) => {
        if (where.orgId) return rows.find((row) => row.orgId === where.orgId) ?? null;
        if (where.id) return rows.find((row) => row.id === where.id) ?? null;
        if (where.slug) return rows.find((row) => row.slug === where.slug) ?? null;
        return null;
      },
      create: async ({ data }: { data: Row }) => {
        if (
          rows.some(
            (row) =>
              row.id === data.id ||
              row.slug === data.slug ||
              (data.orgId != null && row.orgId === data.orgId),
          )
        ) {
          throw uniqueError();
        }
        const row: Row = {
          id: data.id,
          orgId: data.orgId ?? null,
          slug: data.slug,
          displayName: data.displayName,
          status: data.status ?? 'active',
          syncedAt: data.syncedAt,
        };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = rows.find((item) => item.id === where.id);
        if (!row) throw new Error('missing workspace');
        const nextSlug = data.slug ?? row.slug;
        if (rows.some((item) => item !== row && item.slug === nextSlug)) throw uniqueError();
        Object.assign(row, data);
        return row;
      },
    },
  };
}

function sign(options: jsonwebtoken.SignOptions = {}): string {
  return jsonwebtoken.sign({ sub: 'ops-center' }, SECRET, {
    algorithm: 'HS256',
    audience: 'project-ops',
    expiresIn: '5m',
    ...options,
  });
}

describe('provisioning workspaces API', () => {
  const env: Record<string, string> = {};
  const db = memoryPrisma();
  const service = new ProvisioningService(db as never);
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProvisioningController],
      providers: [
        ProvisioningAccessGuard,
        { provide: ProvisioningService, useValue: service },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    const adapterHost = app.get(HttpAdapterHost);
    app.useGlobalFilters(new SentryFilter(adapterHost));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    db.rows.splice(0, db.rows.length);
    for (const key of Object.keys(env)) delete env[key];
    env.PROVISIONING_JWT_SECRET = SECRET;
    env.PROVISIONING_JWT_AUDIENCE = 'project-ops';
  });

  const body = {
    org_id: ORG,
    workspace_id: WORKSPACE,
    slug: 'acme',
    display_name: 'Acme',
  };

  it('returns 404 for every method while the flag is off, even with a valid service JWT', async () => {
    env.PROVISIONING_ENABLED = 'false';
    const token = sign();
    for (const method of ['post', 'get', 'patch'] as const) {
      const call = request(app.getHttpServer())
        [method]('/api/v1/provisioning/workspaces')
        .set('Authorization', `Bearer ${token}`);
      const response = method === 'get' ? await call.query({ org_id: ORG }) : await call.send(body);
      expect(response.status).toBe(404);
    }
    expect(db.rows).toHaveLength(0);
  });

  it('returns 401 problem documents for the wrong audience and an expired exp', async () => {
    env.PROVISIONING_ENABLED = 'true';
    const wrongAudience = await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${sign({ audience: 'email-ops' })}`)
      .send(body);
    expect(wrongAudience.status).toBe(401);
    expect(wrongAudience.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(wrongAudience.body.status).toBe(401);
    expect(wrongAudience.body.detail).toMatch(/audience/i);

    const expired = await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${sign({ expiresIn: -10 })}`)
      .send(body);
    expect(expired.status).toBe(401);
    expect(expired.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(expired.body.detail).toMatch(/expired/i);
    expect(db.rows).toHaveLength(0);
  });

  it('returns the same workspace id on a second create for the same org', async () => {
    env.PROVISIONING_ENABLED = 'true';
    const token = sign();
    const first = await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send(body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      workspace_id: WORKSPACE,
      org_id: ORG,
      slug: 'acme',
      display_name: 'Acme',
      status: 'active',
    });

    const second = await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...body, workspace_id: OTHER_WORKSPACE, display_name: 'Acme Updated' });
    expect(second.status).toBe(200);
    expect(second.body.workspace_id).toBe(WORKSPACE);
    expect(second.body.display_name).toBe('Acme Updated');
    expect(db.rows).toHaveLength(1);
  });

  it('reads a suspended workspace with 200 and still accepts a provisioning patch', async () => {
    env.PROVISIONING_ENABLED = 'true';
    const token = sign();
    await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(201);

    const suspended = await request(app.getHttpServer())
      .patch('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ org_id: ORG, status: 'suspended' });
    expect(suspended.status).toBe(200);
    expect(suspended.body.status).toBe('suspended');
    expect(suspended.body.workspace_id).toBe(WORKSPACE);

    const read = await request(app.getHttpServer())
      .get('/api/v1/provisioning/workspaces')
      .query({ org_id: ORG })
      .set('Authorization', `Bearer ${token}`);
    expect(read.status).toBe(200);
    expect(read.body.status).toBe('suspended');
  });

  it('returns 409 when the slug already belongs to another organization', async () => {
    env.PROVISIONING_ENABLED = 'true';
    const token = sign();
    await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...body, org_id: LEGACY_ORG, workspace_id: LEGACY_ORG })
      .expect(201);

    const conflict = await request(app.getHttpServer())
      .post('/api/v1/provisioning/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send(body);
    expect(conflict.status).toBe(409);
    expect(conflict.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(conflict.body.status).toBe(409);
    expect(conflict.body.detail).toMatch(/slug/i);
    expect(db.rows).toHaveLength(1);
  });

  it('adopts an entitled workspace whose id is the org UUID instead of minting another', async () => {
    env.PROVISIONING_ENABLED = 'true';
    db.rows.push({
      id: LEGACY_ORG,
      orgId: null,
      slug: 'legacy',
      displayName: 'Legacy',
      status: 'active',
    });
    const result = await service.upsert({
      orgId: LEGACY_ORG,
      workspaceId: OTHER_WORKSPACE,
      slug: 'legacy',
      displayName: 'Legacy Org',
    });
    expect(result.created).toBe(false);
    expect(result.workspace.id).toBe(LEGACY_ORG);
    expect(result.workspace.orgId).toBe(LEGACY_ORG);
    expect(db.rows).toHaveLength(1);
  });
});
