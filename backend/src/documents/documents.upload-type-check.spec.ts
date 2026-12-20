import 'reflect-metadata';
import { DocumentsService } from './documents.service';

/**
 * PO-UPLOAD-ACCEPT-LIST-1: the upload type check on POST /documents/upload
 * (uploadFileProxy) is a DENY-list, not an allow-list: only browser-rendered
 * types are refused (DANGEROUS_MIME / DANGEROUS_EXTENSIONS in
 * document-keys.ts, the PO-147-F3 decision). This suite pins the boundary the
 * picker is aligned to: a refused type never reaches the bucket, a type the
 * label advertises is accepted and stored, and the accepted .txt behavior that
 * prompted the lane is recorded as the server's CURRENT behavior (widening or
 * narrowing the server's own check is a separate decision by Aaron).
 */

function makeWorld() {
  const docs: Record<string, any>[] = [];
  const objects = new Map<string, number>();
  const tx = {
    document: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `doc-${docs.length + 1}`, ...data };
        docs.push(row);
        return row;
      }),
    },
  };
  const minio = {
    assertConfiguredOrThrow: () => undefined,
    getBucketName: () => 'shared-bucket',
    uploadObject: jest.fn(async (key: string, _b: Buffer, size: number) => {
      objects.set(key, size);
    }),
  };
  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
  };
  const audit = { log: jest.fn(async () => null) };
  const service = new DocumentsService(
    {} as any,
    minio as any,
    audit as any,
    workspaceContext as any,
  );
  return { docs, objects, minio, service };
}

const staff = { id: 'u-staff', role: 'STAFF', keycloakId: 'kc-staff' } as any;

const file = (originalname: string, mimetype: string) =>
  ({
    originalname,
    mimetype,
    size: 100,
    buffer: Buffer.alloc(100),
  }) as unknown as Express.Multer.File;

describe('PO-UPLOAD-ACCEPT-LIST-1 upload type check (deny-list)', () => {
  it('refuses a type outside the accepted set: .html named over a harmless claim', async () => {
    const w = makeWorld();
    await expect(
      w.service.uploadFileProxy(
        'ws-a',
        staff,
        file('notes.html', 'application/octet-stream'),
        undefined,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(w.minio.uploadObject).not.toHaveBeenCalled();
    expect(w.objects.size).toBe(0);
    expect(w.docs).toHaveLength(0);
  });

  it('accepts a type the label advertises: .pdf is stored and recorded', async () => {
    const w = makeWorld();
    const doc = await w.service.uploadFileProxy(
      'ws-a',
      staff,
      file('brief.pdf', 'application/pdf'),
      undefined,
    );
    expect(w.minio.uploadObject).toHaveBeenCalled();
    expect(w.objects.size).toBe(1);
    expect(doc).toMatchObject({ fileName: 'brief.pdf', status: 'UPLOADED' });
  });

  it('records current server behavior: .txt passes the deny-list check today', async () => {
    const w = makeWorld();
    const doc = await w.service.uploadFileProxy(
      'ws-a',
      staff,
      file('notes.txt', 'text/plain'),
      undefined,
    );
    expect(doc).toMatchObject({ fileName: 'notes.txt', status: 'UPLOADED' });
  });
});
