import 'reflect-metadata';
import {
  ArgumentMetadata,
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CreateDocumentDto } from './create-document.dto';
import { UpdateDocumentDto } from './update-document.dto';
import { DocumentsController } from '../documents.controller';
import { DocumentsService } from '../documents.service';
import { WorkspaceContextService } from '../../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { WorkspaceMembershipGuard } from '../../common/workspace/workspace-membership.guard';
import { globalValidationPipeOptions } from '../../common/http/validation-pipe-options';

/**
 * F87-145-DTO: POST /documents used to let the client set status, fileSize
 * and mimeType on the metadata-only create flow (a client could mint a
 * VERIFIED document with a fake size/type). Those three fields left the DTO;
 * the server sets them (status from the flow, size/type from the stored
 * object). Under the production ValidationPipe options (whitelist +
 * forbidNonWhitelisted, the same object main.ts installs) a body carrying any
 * of them is refused with 400 BEFORE the service sees it, so nothing is
 * stored.
 */

const pipe = new ValidationPipe(globalValidationPipeOptions);
const runPipe = (body: unknown, dto: new () => unknown) =>
  pipe.transform(body, { type: 'body', metatype: dto, data: '' } as ArgumentMetadata);

// DocumentStatus has no APPROVED member; VERIFIED is the highest state the
// old DTO let a caller claim. Both spellings must now be refused.
const poisonedBody = () => ({
  projectId: 'p1',
  fileName: 'deliverable.pdf',
  status: 'approved',
  fileSize: 999999999,
});

describe('CreateDocumentDto under the production ValidationPipe (F87-145-DTO)', () => {
  it('accepts a well-formed metadata-only body', async () => {
    const dto = (await runPipe(
      { projectId: 'p1', fileName: 'deliverable.pdf', description: 'd', tags: ['x'] },
      CreateDocumentDto,
    )) as CreateDocumentDto;
    expect(dto.projectId).toBe('p1');
    expect(dto.fileName).toBe('deliverable.pdf');
  });

  it("refuses a create carrying the client's status and a fake fileSize", async () => {
    await expect(runPipe(poisonedBody(), CreateDocumentDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('refuses status/fileSize/mimeType even when each is individually valid', async () => {
    for (const extra of [
      { status: 'VERIFIED' },
      { status: 'UPLOADED' },
      { fileSize: 42 },
      { mimeType: 'application/pdf' },
    ]) {
      await expect(
        runPipe({ projectId: 'p1', fileName: 'a.pdf', ...extra }, CreateDocumentDto),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('PATCH DTO (PartialType) refuses them too', async () => {
    for (const extra of [
      { status: 'approved' },
      { fileSize: 999999999 },
      { mimeType: 'text/html' },
    ]) {
      await expect(runPipe(extra, UpdateDocumentDto)).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});

describe('POST /documents stores neither the status nor the fake size (F87-145-DTO)', () => {
  let app: INestApplication;
  const service = {
    create: jest.fn(async (_ws: string, _u: unknown, dto: CreateDocumentDto) => ({
      id: 'd1',
      ...dto,
    })),
  };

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
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(globalValidationPipeOptions));
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u-staff', role: 'STAFF' };
      req.workspaceId = 'ws-a';
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());

  it('400s the poisoned create and never reaches the service', async () => {
    service.create.mockClear();
    const res = await request(app.getHttpServer()).post('/documents').send(poisonedBody());
    expect(res.status).toBe(400);
    expect(service.create).not.toHaveBeenCalled();
  });

  it('a clean create reaches the service with only the declared fields', async () => {
    service.create.mockClear();
    const res = await request(app.getHttpServer())
      .post('/documents')
      .send({ projectId: 'p1', fileName: 'deliverable.pdf', description: 'ok' })
      .expect(201);
    expect(service.create).toHaveBeenCalledTimes(1);
    const passed = service.create.mock.calls[0][2] as unknown as Record<string, unknown>;
    expect(passed.fileName).toBe('deliverable.pdf');
    expect(passed).not.toHaveProperty('status');
    expect(passed).not.toHaveProperty('fileSize');
    expect(passed).not.toHaveProperty('mimeType');
    expect(res.body.id).toBe('d1');
  });
});
