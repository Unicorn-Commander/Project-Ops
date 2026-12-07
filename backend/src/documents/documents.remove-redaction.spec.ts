import { Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { DocumentsService } from './documents.service';

/**
 * PO146-R2-4: documents.service.ts logged `error.message` unredacted when the
 * MinIO delete during remove() failed (a MinIO error can quote a presigned URL
 * or a DSN). It must go through redactError. The flow still continues after the
 * failed delete; only the log line changes.
 */

const WS = 'ws-a';
const KEY = 'documents/ws-a/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf';
const SECRET_MSG =
  'S3Error: secret-bearing failure https://minio.example.com/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123 password=s3cret';

describe('DocumentsService.remove: MinIO delete failure log is redacted (PO146-R2-4)', () => {
  it('warns with redactError(error), never the raw message', async () => {
    const doc = {
      id: 'd1',
      workspaceId: WS,
      s3Key: KEY,
      status: 'UPLOADED',
      fileSize: 5,
      fileName: 'a.pdf',
      projectId: null,
    };
    const tx = {
      document: {
        findFirst: jest.fn(async () => ({ ...doc, project: null, uploadedBy: null })),
        delete: jest.fn(async () => doc),
      },
      project: { findFirst: jest.fn(async () => null) },
    };
    const workspaceContext = {
      hasManagementRole: async () => true,
      runForUser: (_u: unknown, fn: (t: unknown) => Promise<any>) => fn(tx),
    } as any;
    const minioService = {
      deleteObject: jest.fn().mockRejectedValue(new Error(SECRET_MSG)),
    } as any;
    const auditService = { log: jest.fn() } as any;

    const service = new DocumentsService({} as any, minioService, auditService, workspaceContext);
    const warnSpy = jest
      .spyOn((service as any).logger as Logger, 'warn')
      .mockImplementation(() => undefined);

    const user = { id: 'u1', role: UserRole.MANAGER, keycloakId: 'k1' } as any;
    const deleted = await service.remove(WS, user, 'd1');

    expect(deleted).toBeTruthy();
    expect(tx.document.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            { id: 'd1', workspaceId: WS },
            { OR: [{ projectId: null }, { project: { workspaceId: WS } }] },
          ],
        },
      }),
    );
    expect(minioService.deleteObject).toHaveBeenCalledWith(KEY);
    const logged = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('Failed to delete file from MinIO');
    expect(logged).not.toContain('deadbeef');
    expect(logged).not.toContain('AKIA123');
    expect(logged).not.toContain('s3cret');
  });
});
