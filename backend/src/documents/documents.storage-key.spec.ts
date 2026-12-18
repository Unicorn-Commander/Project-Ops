import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { UserRole } from '@prisma/client';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { MinioService } from './minio.service';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import {
  MAX_FILE_SIZE,
  isIssuedKeyFor,
  isKeyInWorkspace,
  legacyProjectIdOf,
} from './document-keys';

/**
 * Task 4619fbbd D1: all workspaces share one bucket, so the server owns every
 * object key. Fake Prisma tx + fake MinIO (no network); the real controller,
 * service and the app's ValidationPipe settings (whitelist + forbidNonWhitelisted).
 */

const WS_A = 'ws-a';
const WS_B = 'ws-b';
const UUID = '0b9c3f1e-2a4d-4c8e-9f10-1234567890ab';

type Row = Record<string, any>;

function makeWorld() {
  const docs: Row[] = [];
  const projects: Row[] = [
    { id: 'pa', workspaceId: WS_A },
    { id: 'pb', workspaceId: WS_B },
  ];
  let seq = 0;
  const matches = (row: Row, where: Row = {}): boolean => {
    if (!where || typeof where !== 'object') return true;
    if (Array.isArray(where.AND) && !where.AND.every((clause: Row) => matches(row, clause))) {
      return false;
    }
    if (Array.isArray(where.OR) && !where.OR.some((clause: Row) => matches(row, clause))) {
      return false;
    }
    return Object.entries(where).every(([key, value]) => {
      if (key === 'AND' || key === 'OR') return true;
      if (key === 'project') {
        const project = projects.find((candidate) => candidate.id === row.projectId);
        return project !== undefined && matches(project, value);
      }
      if (value && typeof value === 'object') {
        if ('is' in value) return matches(row[key], value.is);
        if ('not' in value) return row[key] !== value.not;
      }
      return value === null ? row[key] == null : row[key] === value;
    });
  };
  const withRequestedRelations = (row: Row, args: any) => ({
    ...row,
    ...(args?.include?.project || args?.select?.project
      ? { project: projects.find((project) => project.id === row.projectId) ?? null }
      : {}),
  });
  const tx = {
    document: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `doc-${++seq}`, ...data };
        docs.push(row);
        return row;
      }),
      findFirst: jest.fn(async (args: any) => {
        const d = docs.find((candidate) => matches(candidate, args.where));
        return d ? withRequestedRelations(d, args) : null;
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const d = docs.find((r) => matches(r, where));
        if (!d) return null;
        return { ...d, project: projects.find((p) => p.id === d.projectId) ?? null };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const d = docs.find((r) => matches(r, where));
        if (!d) throw new Error('not found');
        Object.assign(d, data);
        return d;
      }),
      delete: jest.fn(async ({ where }: any) => {
        const i = docs.findIndex((r) => matches(r, where));
        return docs.splice(i, 1)[0];
      }),
    },
    project: {
      findFirst: jest.fn(async ({ where }: any) => projects.find((p) => matches(p, where)) ?? null),
    },
  };
  const objects = new Map<string, number>();
  const minio = {
    // PO-SEAT-3: tests model a deployment WITH storage; keep the refusal hook
    // inert here (the not-configured path is covered in documents.storage-off.spec.ts).
    assertConfiguredOrThrow: () => undefined,
    isConfigured: () => true,
    getBucketName: () => 'shared-bucket',
    getPresignedUploadPost: jest.fn(async (key: string, _maxBytes: number, _ttl: number) => ({
      url: 'https://minio.example.com/shared-bucket',
      fields: { key, bucket: 'shared-bucket', policy: 'b64policy' },
    })),
    getPresignedDownloadUrl: jest.fn(
      async (key: string, _exp?: number, fileName?: string, contentType?: string) =>
        `https://minio.example.com/${key}?get&rd=${encodeURIComponent(
          JSON.stringify({ fileName, contentType }),
        )}`,
    ),
    getObjectStat: jest.fn(async (key: string) => {
      if (!objects.has(key)) throw new Error('NotFound');
      return { size: objects.get(key) };
    }),
    getObjectStream: jest.fn(async () => ({ pipe: (res: any) => res.end('bytes') })),
    uploadObject: jest.fn(async (key: string, _b: Buffer, size: number) => {
      objects.set(key, size);
    }),
    deleteObject: jest.fn(async (key: string) => {
      objects.delete(key);
    }),
  };
  const workspaceContext = {
    // runForUser trusts the workspace the service passes; assert it is the
    // request's, never a body value.
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any, _ws: string) => fn(tx)),
    resolveFederationDelegation: async () => ({ kind: 'none' }),
  };
  const audit = { log: jest.fn(async () => null) };
  const service = new DocumentsService(
    {} as any,
    minio as any,
    audit as any,
    workspaceContext as any,
  );
  return { docs, projects, objects, tx, minio, workspaceContext, audit, service };
}

const staff = { id: 'u-staff', role: UserRole.STAFF, keycloakId: 'kc-staff' } as any;
const admin = { id: 'u-admin', role: UserRole.ADMIN, keycloakId: 'kc-admin' } as any;

describe('document-keys ownership helpers', () => {
  it('isIssuedKeyFor accepts only documents/<ws>/<uuid>.<ext> for that workspace', () => {
    expect(isIssuedKeyFor(`documents/${WS_A}/${UUID}.pdf`, WS_A)).toBe(true);
    expect(isIssuedKeyFor(`documents/${WS_B}/${UUID}.pdf`, WS_A)).toBe(false);
    expect(isIssuedKeyFor(`documents/${WS_A}/../${WS_B}/${UUID}.pdf`, WS_A)).toBe(false);
    expect(isIssuedKeyFor(`documents/${WS_A}/x/${UUID}.pdf`, WS_A)).toBe(false);
    expect(isIssuedKeyFor(`projects/pa/${UUID}.pdf`, WS_A)).toBe(false);
    expect(isIssuedKeyFor(undefined, WS_A)).toBe(false);
  });

  it('isKeyInWorkspace: own prefixes yes, other workspace / traversal no', () => {
    const row = (s3Key: string, workspaceId = WS_A) => ({ s3Key, workspaceId });
    expect(isKeyInWorkspace(row(`documents/${WS_A}/${UUID}.pdf`), WS_A)).toBe(true);
    expect(isKeyInWorkspace(row(`quotes/${WS_A}/q1/v1/q.pdf`), WS_A)).toBe(true);
    expect(isKeyInWorkspace(row(`unassigned/${UUID}.pdf`), WS_A)).toBe(true);
    expect(isKeyInWorkspace(row(`documents/${WS_B}/${UUID}.pdf`), WS_A)).toBe(false);
    expect(isKeyInWorkspace(row(`documents/${WS_A}/../${WS_B}/x.pdf`), WS_A)).toBe(false);
    expect(isKeyInWorkspace(row(`documents/${WS_A}/${UUID}.pdf`, WS_B), WS_A)).toBe(false);
    expect(isKeyInWorkspace(row(`invoices/${WS_B}/inv.pdf`), WS_A)).toBe(false);
    expect(legacyProjectIdOf(`projects/pb/${UUID}.pdf`)).toBe('pb');
    expect(legacyProjectIdOf(`projects/pb/anything.pdf`)).toBeNull();
  });
});

describe('DocumentsService: presigned URLs are safe on same-site storage', () => {
  it('presign refuses text/html and image/svg+xml (400, no URL, no row)', async () => {
    for (const mime of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
      const w = makeWorld();
      await expect(
        w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'page.html', 100, mime),
      ).rejects.toMatchObject({ status: 400 });
      expect(w.minio.getPresignedUploadPost).not.toHaveBeenCalled();
      expect(w.docs).toHaveLength(0);
    }
  });

  it('presign issues a POST policy capped at the CLAIMED size (PO-UP-1)', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 4096);
    // Storage enforces content-length-range [claimed, claimed]: the check is
    // on the bytes actually sent, not on the number the caller typed.
    expect(w.minio.getPresignedUploadPost).toHaveBeenCalledWith(issued.s3Key, 4096, 3600);
    expect(issued.uploadMethod).toBe('POST');
    expect(issued.uploadUrl).toBe('https://minio.example.com/shared-bucket');
    expect(issued.uploadFields).toMatchObject({ key: issued.s3Key, policy: 'b64policy' });
  });

  it('presign never signs a range above the 100 MB cap', async () => {
    const w = makeWorld();
    await expect(
      w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', MAX_FILE_SIZE + 1),
    ).rejects.toMatchObject({ status: 400 });
    expect(w.minio.getPresignedUploadPost).not.toHaveBeenCalled();
    await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', MAX_FILE_SIZE);
    expect(w.minio.getPresignedUploadPost).toHaveBeenCalledWith(
      expect.any(String),
      MAX_FILE_SIZE,
      3600,
    );
  });

  it('confirm refuses an object larger than the claimed size and deletes it (PO-UP-1)', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 4096);
    // 5 MB arrived where 4096 bytes were declared.
    w.objects.set(issued.s3Key, 5 * 1024 * 1024);

    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 4096, 'application/pdf', issued.s3Key),
    ).rejects.toMatchObject({ status: 400 });

    expect(w.minio.deleteObject).toHaveBeenCalledWith(issued.s3Key);
    expect(w.objects.has(issued.s3Key)).toBe(false);
    // Never promoted: the row is still PENDING with no size.
    expect(w.docs[0]).toMatchObject({ status: 'PENDING', fileSize: 0 });
  });

  it('confirm refuses an object over the cap whatever size is claimed, and deletes it', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 4096);
    w.objects.set(issued.s3Key, MAX_FILE_SIZE + 1);

    await expect(
      w.service.confirmUpload(
        WS_A,
        staff,
        'pa',
        'x.pdf',
        MAX_FILE_SIZE,
        'application/pdf',
        issued.s3Key,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(w.objects.has(issued.s3Key)).toBe(false);
    expect(w.docs[0].status).toBe('PENDING');
  });

  it('confirm accepts an object at or under the claimed size and records the STORED size', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 4096);
    w.objects.set(issued.s3Key, 4000);
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'x.pdf',
      4096,
      'application/pdf',
      issued.s3Key,
    );
    expect(doc).toMatchObject({ status: 'UPLOADED', fileSize: 4000 });
    expect(w.minio.deleteObject).not.toHaveBeenCalled();
  });

  it('persists confirmed PowerPoint with generic MIME metadata', async () => {
    const w = makeWorld();
    const fileName = 'confirmed-deck.pptx';
    const mimeType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    const issued = await w.service.generatePresignedUploadUrl(
      WS_A,
      staff,
      'pa',
      fileName,
      100,
      mimeType,
    );
    w.objects.set(issued.s3Key, 100);
    await w.service.confirmUpload(WS_A, staff, 'pa', fileName, 100, mimeType, issued.s3Key);
    expect(w.docs[0]).toMatchObject({
      id: issued.documentId,
      fileName,
      status: 'UPLOADED',
      mimeType: 'application/octet-stream',
    });
  });

  it('presigned GET forces attachment disposition and a safe server type', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'Brief.PDF', 2048);
    w.objects.set(issued.s3Key, 2048);
    // Client claims a (non-dangerous) type; confirm stores the server-derived one.
    await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'Brief.PDF',
      2048,
      'application/octet-stream',
      issued.s3Key,
    );

    const url = await w.service.generatePresignedDownloadUrl(WS_A, staff, issued.documentId);
    const rd = JSON.parse(decodeURIComponent(url.split('rd=')[1])) as {
      fileName: string;
      contentType: string;
    };
    expect(rd.fileName).toBe('Brief.PDF');
    expect(rd.contentType).toBe('application/pdf'); // server-derived, never the client claim
    expect(w.minio.getPresignedDownloadUrl).toHaveBeenCalledWith(
      issued.s3Key,
      3600,
      'Brief.PDF',
      'application/pdf',
    );
  });

  it('presigned GET for an unsafe extension falls back to octet-stream', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.xlsx', 100);
    w.objects.set(issued.s3Key, 100);
    await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'x.xlsx',
      100,
      'application/octet-stream',
      issued.s3Key,
    );

    await w.service.generatePresignedDownloadUrl(WS_A, staff, issued.documentId);
    expect(w.minio.getPresignedDownloadUrl).toHaveBeenCalledWith(
      issued.s3Key,
      3600,
      'x.xlsx',
      'application/octet-stream',
    );
  });

  it('confirm refuses text/html/svg even when presign was issued for a safe claim (400)', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 100);
    w.objects.set(issued.s3Key, 100);
    for (const mime of ['text/html', 'image/svg+xml']) {
      await expect(
        w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 100, mime, issued.s3Key),
      ).rejects.toMatchObject({ status: 400 });
    }
    // Row is still PENDING, object untouched.
    expect(w.docs).toHaveLength(1);
    expect(w.docs[0].status).toBe('PENDING');
    expect(w.objects.has(issued.s3Key)).toBe(true);
  });

  it('presign and confirm accept code files and XML, stored as octet-stream (PO-147-F3)', async () => {
    for (const [name, mime] of [
      ['feed.xml', 'text/xml'],
      ['data.xml', 'application/xml'],
      ['app.js', 'text/javascript'],
      ['w.mjs', 'application/javascript'],
      ['view.jsx', 'application/octet-stream'],
      ['main.ts', 'video/mp2t'],
      ['App.vue', 'application/octet-stream'],
      ['tool.py', 'text/x-python'],
    ]) {
      const w = makeWorld();
      const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', name, 100, mime);
      w.objects.set(issued.s3Key, 100);
      const doc = await w.service.confirmUpload(WS_A, staff, 'pa', name, 100, mime, issued.s3Key);
      expect(doc.status).toBe('UPLOADED');
      // Never the client's claim: the download type is server-derived, and for
      // these it is a plain attachment.
      const url = await w.service.generatePresignedDownloadUrl(WS_A, staff, issued.documentId);
      const rd = JSON.parse(decodeURIComponent(url.split('rd=')[1])) as { contentType: string };
      expect(rd.contentType).toBe('application/octet-stream');
    }
  });

  it('presign and confirm refuse dangerous EXTENSIONS even with a harmless claimed mime', async () => {
    for (const name of ['page.html', 'x.HTM', 'logo.svg', 'doc.xhtml', 'inc.SHTML']) {
      const w = makeWorld();
      await expect(
        w.service.generatePresignedUploadUrl(
          WS_A,
          staff,
          'pa',
          name,
          100,
          'application/octet-stream',
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(w.minio.getPresignedUploadPost).not.toHaveBeenCalled();
      expect(w.docs).toHaveLength(0);

      const w2 = makeWorld();
      // A presign issued for a SAFE name cannot be confirmed as a dangerous name.
      const issued = await w2.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 100);
      w2.objects.set(issued.s3Key, 100);
      await expect(
        w2.service.confirmUpload(
          WS_A,
          staff,
          'pa',
          name,
          100,
          'application/octet-stream',
          issued.s3Key,
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(w2.docs[0].status).toBe('PENDING');
    }
  });

  it('proxy upload refuses a dangerous extension even with a harmless mimetype', async () => {
    const w = makeWorld();
    const file = {
      originalname: 'icon.svg',
      mimetype: 'image/png',
      size: 100,
      buffer: Buffer.alloc(100),
    } as unknown as Express.Multer.File;
    await expect(w.service.uploadFileProxy(WS_A, staff, file, 'pa')).rejects.toMatchObject({
      status: 400,
    });
    expect(w.minio.uploadObject).not.toHaveBeenCalled();
  });

  it('confirm stores the server-derived mime type, not the client claim', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'Brief.PDF', 2048);
    w.objects.set(issued.s3Key, 2048);
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'Brief.PDF',
      2048,
      'application/octet-stream',
      issued.s3Key,
    );
    expect(doc.mimeType).toBe('application/pdf');
  });

  it('an oversized stored object is refused at confirm AND deleted from the bucket', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 100);
    w.objects.set(issued.s3Key, 100 * 1024 * 1024 + 1);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 100, 'application/pdf', issued.s3Key),
    ).rejects.toMatchObject({ status: 400 });
    expect(w.minio.deleteObject).toHaveBeenCalledWith(issued.s3Key);
    expect(w.objects.has(issued.s3Key)).toBe(false);
    // Row is never promoted.
    expect(w.docs).toHaveLength(1);
    expect(w.docs[0].status).toBe('PENDING');
  });

  it('an empty stored object is refused at confirm (row stays PENDING)', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 100);
    w.objects.set(issued.s3Key, 0);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 100, 'application/pdf', issued.s3Key),
    ).rejects.toMatchObject({ status: 400 });
    expect(w.docs[0].status).toBe('PENDING');
  });

  it('proxy upload refuses a dangerous mime type before touching storage', async () => {
    const w = makeWorld();
    const file = {
      originalname: 'page.html',
      mimetype: 'text/html',
      size: 100,
      buffer: Buffer.alloc(100),
    } as unknown as Express.Multer.File;
    await expect(w.service.uploadFileProxy(WS_A, staff, file, 'pa')).rejects.toMatchObject({
      status: 400,
    });
    expect(w.minio.uploadObject).not.toHaveBeenCalled();
    expect(w.objects.size).toBe(0);
    expect(w.docs).toHaveLength(0);
  });
});

describe('DocumentsService: server-owned storage keys (D1)', () => {
  it('presign -> upload -> confirm -> download -> delete still works', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'Brief.PDF', 2048);
    expect(isIssuedKeyFor(issued.s3Key, WS_A)).toBe(true);
    expect(issued.s3Key.endsWith('.pdf')).toBe(true);

    w.objects.set(issued.s3Key, 2048); // the browser PUT to the presigned URL
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'Brief.PDF',
      2048,
      'application/pdf',
      issued.s3Key,
    );
    expect(doc.id).toBe(issued.documentId);
    expect(doc.status).toBe('UPLOADED');
    expect(doc.s3Key).toBe(issued.s3Key);
    expect(w.docs).toHaveLength(1);

    await expect(w.service.generatePresignedDownloadUrl(WS_A, staff, doc.id)).resolves.toContain(
      issued.s3Key,
    );
    const dl = await w.service.downloadFileProxy(WS_A, staff, doc.id);
    expect(w.minio.getObjectStream).toHaveBeenCalledWith(issued.s3Key);
    expect(dl.fileName).toBe('Brief.PDF');

    await w.service.remove(WS_A, admin, doc.id);
    expect(w.minio.deleteObject).toHaveBeenCalledWith(issued.s3Key);
    expect(w.docs).toHaveLength(0);
  });

  it("confirm-upload with another workspace's key is refused (403) and writes nothing", async () => {
    const w = makeWorld();
    const theirs = await w.service.generatePresignedUploadUrl(WS_B, staff, 'pb', 'x.pdf', 10);
    w.objects.set(theirs.s3Key, 10);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 10, 'application/pdf', theirs.s3Key),
    ).rejects.toMatchObject({ status: 403 });
    expect(w.docs.filter((d) => d.workspaceId === WS_A)).toHaveLength(0);
    expect(w.tx.document.update).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy project key', `projects/pb/${UUID}.pdf`],
    ['quote key', `quotes/${WS_B}/q1/v1/q.pdf`],
    ['traversal', `documents/${WS_A}/../${WS_B}/${UUID}.pdf`],
  ])('confirm-upload refuses a non-issued key: %s', async (_label, key) => {
    const w = makeWorld();
    w.objects.set(key, 10);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 10, 'application/pdf', key),
    ).rejects.toMatchObject({ status: 403 });
    expect(w.minio.getObjectStat).not.toHaveBeenCalled();
  });

  it('confirm-upload refuses a well-formed own-prefix key the server never issued', async () => {
    const w = makeWorld();
    const key = `documents/${WS_A}/${UUID}.pdf`;
    w.objects.set(key, 10);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 10, 'application/pdf', key),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('confirm-upload needs the object to exist (HeadObject) and records its real size', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'x.pdf', 10);
    await expect(
      w.service.confirmUpload(WS_A, staff, 'pa', 'x.pdf', 10, 'application/pdf', issued.s3Key),
    ).rejects.toMatchObject({ status: 400 });

    // Smaller than the 10 bytes claimed: the STORED size is what is recorded.
    w.objects.set(issued.s3Key, 7);
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'x.pdf',
      10,
      'application/pdf',
      issued.s3Key,
    );
    expect(doc.fileSize).toBe(7);
  });

  it('create() ignores s3Key/s3Bucket smuggled past the DTO and issues its own key', async () => {
    const w = makeWorld();
    const doc = await w.service.create(WS_A, staff, {
      projectId: 'pa',
      fileName: 'n.pdf',
      fileSize: 5,
      mimeType: 'application/pdf',
      s3Key: `documents/${WS_B}/${UUID}.pdf`,
      s3Bucket: 'other',
      workspaceId: WS_B,
    } as any);
    expect(doc.s3Key).not.toContain(WS_B);
    expect(isIssuedKeyFor(doc.s3Key, WS_A)).toBe(true);
    expect(doc.s3Bucket).toBe('shared-bucket');
    expect(doc.workspaceId).toBe(WS_A);
  });

  it('update() drops s3Key/s3Bucket even if a caller passes them', async () => {
    const w = makeWorld();
    w.docs.push({ id: 'd1', workspaceId: WS_A, s3Key: `documents/${WS_A}/${UUID}.pdf` });
    await w.service.update(WS_A, staff, 'd1', {
      description: 'ok',
      s3Key: `documents/${WS_B}/${UUID}.pdf`,
      s3Bucket: 'other',
    } as any);
    const data = w.tx.document.update.mock.calls[0][0].data;
    expect(data).toEqual({ description: 'ok' });
    expect(w.docs[0].s3Key).toBe(`documents/${WS_A}/${UUID}.pdf`);
  });

  const foreignRow = (s3Key: string, projectId: string | null = 'pa') => ({
    id: 'd-x',
    workspaceId: WS_A,
    projectId,
    s3Key,
    status: 'UPLOADED',
    fileSize: 10,
    fileName: 'theirs.pdf',
    mimeType: 'application/pdf',
  });

  it.each([
    ['other workspace prefix', `documents/${WS_B}/${UUID}.pdf`],
    ['legacy key of a project in another workspace', `projects/pb/${UUID}.pdf`],
    ['other workspace quote', `quotes/${WS_B}/q/v1/q.pdf`],
    ['arbitrary key', 'invoices/ws-b/inv-1.pdf'],
  ])(
    'remove() on a row keyed outside its workspace (%s) does NOT call deleteObject',
    async (_l, key) => {
      const w = makeWorld();
      w.docs.push(foreignRow(key));
      await w.service.remove(WS_A, admin, 'd-x');
      expect(w.minio.deleteObject).not.toHaveBeenCalled();
      expect(w.docs).toHaveLength(0); // the bad row itself is still removed
    },
  );

  it('remove() still deletes a legacy projects/<own project>/ key', async () => {
    const w = makeWorld();
    w.docs.push(foreignRow(`projects/pa/${UUID}.pdf`));
    await w.service.remove(WS_A, admin, 'd-x');
    expect(w.minio.deleteObject).toHaveBeenCalledWith(`projects/pa/${UUID}.pdf`);
  });

  it('download, view and presign refuse a key outside the workspace (403, no storage call)', async () => {
    const w = makeWorld();
    w.docs.push(foreignRow(`documents/${WS_B}/${UUID}.pdf`));
    await expect(w.service.downloadFileProxy(WS_A, staff, 'd-x')).rejects.toMatchObject({
      status: 403,
    });
    await expect(w.service.generatePresignedDownloadUrl(WS_A, staff, 'd-x')).rejects.toMatchObject({
      status: 403,
    });
    expect(w.minio.getObjectStream).not.toHaveBeenCalled();
    expect(w.minio.getPresignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('every ownership check runs in the request workspace', async () => {
    const w = makeWorld();
    w.docs.push(foreignRow(`projects/pb/${UUID}.pdf`));
    await w.service.remove(WS_A, admin, 'd-x');
    expect(w.tx.document.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { id: 'd-x', workspaceId: WS_A },
            { OR: [{ projectId: null }, { project: { workspaceId: WS_A } }] },
          ]),
        },
      }),
    );
    expect(w.tx.project.findFirst).toHaveBeenCalledWith({
      where: { id: 'pb', workspaceId: WS_A },
      select: { id: true },
    });
    for (const call of w.workspaceContext.runForUser.mock.calls) {
      expect(call[2]).toBe(WS_A);
    }
  });
});

describe('Documents HTTP: client cannot set storage fields (D1)', () => {
  let app: INestApplication;
  let w: ReturnType<typeof makeWorld>;

  beforeAll(async () => {
    w = makeWorld();
    const mod = await Test.createTestingModule({
      controllers: [DocumentsController],
      providers: [
        DocumentsService,
        { provide: PrismaService, useValue: {} },
        { provide: MinioService, useValue: w.minio },
        { provide: AuditService, useValue: w.audit },
        { provide: WorkspaceContextService, useValue: w.workspaceContext },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: any, next: any) => {
      req.user = staff;
      req.workspaceId = WS_A; // request context, never the body
      next();
    });
    // Same options as main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });
  afterAll(() => app.close());

  // F87-145-DTO: fileSize/mimeType left the create DTO — the server sets
  // them — so the well-formed body is now just projectId + fileName.
  const body = {
    projectId: 'pa',
    fileName: 'n.pdf',
  };

  it('POST /documents with s3Key is 400 and writes nothing', async () => {
    const before = w.docs.length;
    await request(app.getHttpServer())
      .post('/documents')
      .send({ ...body, s3Key: `documents/${WS_B}/${UUID}.pdf` })
      .expect(400);
    await request(app.getHttpServer())
      .post('/documents')
      .send({ ...body, s3Bucket: 'other' })
      .expect(400);
    expect(w.docs.length).toBe(before);
  });

  it('POST /documents without storage fields gets a server key in this workspace', async () => {
    const res = await request(app.getHttpServer()).post('/documents').send(body).expect(201);
    expect(isIssuedKeyFor(res.body.s3Key, WS_A)).toBe(true);
  });

  it('PATCH /documents/:id with s3Key is 400 and the key is unchanged', async () => {
    w.docs.push({ id: 'd-p', workspaceId: WS_A, s3Key: `documents/${WS_A}/${UUID}.pdf` });
    await request(app.getHttpServer())
      .patch('/documents/d-p')
      .send({ s3Key: `documents/${WS_B}/${UUID}.pdf` })
      .expect(400);
    expect(w.docs.find((d) => d.id === 'd-p')!.s3Key).toBe(`documents/${WS_A}/${UUID}.pdf`);
  });

  it('POST /documents/confirm-upload is 410 Gone, even with a foreign key', async () => {
    const key = `documents/${WS_B}/${UUID}.pdf`;
    const res = await request(app.getHttpServer())
      .post('/documents/confirm-upload')
      .send({ ...body, storagePath: key })
      .expect(410);
    expect(res.body).toEqual({ error: 'gone', detail: 'use POST /documents/upload' });
  });
});

describe('PO-UP-3 downloadFileProxy serves the server-derived safe type', () => {
  it('uses safeDownloadType(fileName), never the stored client mime type', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'report.pdf', 16);
    w.objects.set(issued.s3Key, 16);
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'report.pdf',
      16,
      'application/pdf',
      issued.s3Key,
    );
    // Simulate a client-chosen stored type (the proxy/MCP upload paths store
    // the caller's mime type): a renderable HTML type on a .pdf object.
    w.docs.find((d) => d.id === doc.id)!.mimeType = 'text/html';

    const dl = await w.service.downloadFileProxy(WS_A, staff, doc.id);
    // safeDownloadType('report.pdf') => application/pdf, NOT the stored text/html.
    expect(dl.mimeType).toBe('application/pdf');
  });

  it('forces octet-stream when the extension is not an inline type', async () => {
    const w = makeWorld();
    const issued = await w.service.generatePresignedUploadUrl(WS_A, staff, 'pa', 'data.csv', 5);
    w.objects.set(issued.s3Key, 5);
    const doc = await w.service.confirmUpload(
      WS_A,
      staff,
      'pa',
      'data.csv',
      5,
      'text/csv',
      issued.s3Key,
    );
    expect(doc.mimeType).toBe('text/csv'); // stored client-chosen type

    const dl = await w.service.downloadFileProxy(WS_A, staff, doc.id);
    // .csv is not an inline type => octet-stream, not the stored text/csv.
    expect(dl.mimeType).toBe('application/octet-stream');
  });
});

describe('PO-IDOR-A DocumentsService.update foreign projectId', () => {
  it('404s and writes nothing when the body projectId is in another workspace', async () => {
    const w = makeWorld();
    w.docs.push({
      id: 'd1',
      workspaceId: WS_A,
      projectId: 'pa',
      s3Key: `documents/${WS_A}/${UUID}.pdf`,
    });
    await expect(
      w.service.update(WS_A, staff, 'd1', { projectId: 'pb' } as any),
    ).rejects.toMatchObject({ status: 404 });
    expect(w.tx.document.update).not.toHaveBeenCalled();
    expect(w.docs.find((d) => d.id === 'd1')!.projectId).toBe('pa');
  });

  it('writes when the body projectId is in this workspace', async () => {
    const w = makeWorld();
    w.docs.push({
      id: 'd2',
      workspaceId: WS_A,
      projectId: 'pa',
      s3Key: `documents/${WS_A}/${UUID}.pdf`,
    });
    await w.service.update(WS_A, staff, 'd2', { projectId: 'pa' } as any);
    expect(w.tx.document.update).toHaveBeenCalled();
  });

  // F5: the edited document's :id must be loaded in-workspace before update.
  it('F5 404s and writes nothing when the edited document is in another workspace', async () => {
    const w = makeWorld();
    w.docs.push({
      id: 'd-foreign',
      workspaceId: WS_B,
      projectId: 'pb',
      s3Key: `documents/${WS_B}/${UUID}.pdf`,
    });
    await expect(
      w.service.update(WS_A, staff, 'd-foreign', { description: 'x' } as any),
    ).rejects.toMatchObject({ status: 404 });
    expect(w.tx.document.update).not.toHaveBeenCalled();
    expect(w.docs.find((d) => d.id === 'd-foreign')!.workspaceId).toBe(WS_B);
  });
});

// F2: the CREATE paths must reject a foreign/missing body projectId before the
// write, with the identical 404 and no row written. F4: the lookup where must
// include workspaceId.
describe('F2 DocumentsService create paths refuse foreign projectId', () => {
  it('create() 404s and writes nothing for a foreign projectId', async () => {
    const w = makeWorld();
    await expect(
      w.service.create(WS_A, staff, {
        projectId: 'pb',
        fileName: 'n.pdf',
        fileSize: 5,
        mimeType: 'application/pdf',
      } as any),
    ).rejects.toMatchObject({ status: 404 });
    expect(w.tx.document.create).not.toHaveBeenCalled();
    expect(w.docs).toHaveLength(0);
  });

  it('create() gives a missing id the identical 404 as a foreign id', async () => {
    const w = makeWorld();
    let foreign: any, missing: any;
    await w.service
      .create(WS_A, staff, {
        projectId: 'pb',
        fileName: 'n.pdf',
        fileSize: 5,
        mimeType: 'application/pdf',
      } as any)
      .catch((e) => (foreign = e));
    await w.service
      .create(WS_A, staff, {
        projectId: 'p-none',
        fileName: 'n.pdf',
        fileSize: 5,
        mimeType: 'application/pdf',
      } as any)
      .catch((e) => (missing = e));
    expect(foreign?.status).toBe(404);
    expect(missing?.status).toBe(foreign?.status);
  });

  it('create() lookup where includes workspaceId (F4)', async () => {
    const w = makeWorld();
    await w.service.create(WS_A, staff, {
      projectId: 'pa',
      fileName: 'n.pdf',
      fileSize: 5,
      mimeType: 'application/pdf',
    } as any);
    expect(w.tx.project.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS_A }) }),
    );
  });

  it('create() writes when the projectId is in this workspace', async () => {
    const w = makeWorld();
    const doc = await w.service.create(WS_A, staff, {
      projectId: 'pa',
      fileName: 'n.pdf',
      fileSize: 5,
      mimeType: 'application/pdf',
    } as any);
    expect(doc.projectId).toBe('pa');
  });

  // PO-DOC-3: the project check runs BEFORE uploadObject, so a foreign
  // projectId uploads nothing to the bucket, not just skips the row.
  it('uploadFileProxy 404s and uploads nothing for a foreign projectId', async () => {
    const w = makeWorld();
    const file = {
      originalname: 'x.pdf',
      mimetype: 'application/pdf',
      size: 10,
      buffer: Buffer.alloc(10),
    } as unknown as Express.Multer.File;
    await expect(w.service.uploadFileProxy(WS_A, staff, file, 'pb')).rejects.toMatchObject({
      status: 404,
    });
    expect(w.minio.uploadObject).not.toHaveBeenCalled();
    expect(w.objects.size).toBe(0);
    expect(w.tx.document.create).not.toHaveBeenCalled();
    expect(w.docs).toHaveLength(0);
  });

  it('presign 404s and writes no row for a foreign projectId', async () => {
    const w = makeWorld();
    await expect(
      w.service.generatePresignedUploadUrl(WS_A, staff, 'pb', 'x.pdf', 100),
    ).rejects.toMatchObject({ status: 404 });
    expect(w.tx.document.create).not.toHaveBeenCalled();
    expect(w.docs).toHaveLength(0);
  });
});
