import { MinioService } from './minio.service';

/**
 * Task cf96eed3 (send-back P1-1..P1-4): the presigned helpers must not be able
 * to serve a stored object with the client-chosen Content-Type, and the upload
 * URL must not pretend to enforce a size the storage never enforces. The
 * signing client is faked; no network is touched.
 */
describe('MinioService presigned helpers (same-site storage safety)', () => {
  function makeService(
    signedHeaders: (call: { object: string; headers?: Record<string, string> }) => void,
  ) {
    const presignedGetObject = jest.fn(
      async (_bucket: string, object: string, _exp?: number, headers?: Record<string, string>) => {
        signedHeaders({ object, headers });
        return `https://storage.example.com/${encodeURIComponent(object)}?signed`;
      },
    );
    const presignedPutObject = jest.fn(async (_bucket: string, object: string, _exp?: number) => {
      return `https://storage.example.com/${encodeURIComponent(object)}?signed-put`;
    });
    const client = { presignedGetObject, presignedPutObject } as any;
    const service = new MinioService({
      get: (key: string, fallback: string) => (key === 'MINIO_BUCKET_NAME' ? 'bkt' : fallback),
    } as any);
    (service as any).signingClient = client;
    return { service, presignedGetObject, presignedPutObject };
  }

  it('getPresignedDownloadUrl ALWAYS signs attachment + safe type, even when the caller passes nothing', async () => {
    let seen: { object: string; headers?: Record<string, string> } | null = null;
    const { service } = makeService((c) => (seen = c));
    await service.getPresignedDownloadUrl('documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf');
    expect(seen!.headers).toMatchObject({
      'response-content-disposition':
        'attachment; filename="0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf"',
      'response-content-type': 'application/octet-stream',
    });
  });

  it('getPresignedDownloadUrl signs the caller-supplied safe name and type', async () => {
    let seen: { object: string; headers?: Record<string, string> } | null = null;
    const { service } = makeService((c) => (seen = c));
    const url = await service.getPresignedDownloadUrl(
      'documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf',
      3600,
      'Brief.PDF',
      'application/pdf',
    );
    expect(url).toContain('signed');
    expect(seen!.headers).toMatchObject({
      'response-content-disposition': 'attachment; filename="Brief.PDF"',
      'response-content-type': 'application/pdf',
    });
  });

  it('getPresignedDownloadUrl sanitizes the filename (no quote-breakout)', async () => {
    let seen: { object: string; headers?: Record<string, string> } | null = null;
    const { service } = makeService((c) => (seen = c));
    await service.getPresignedDownloadUrl('documents/ws1/x.pdf', 3600, 'a".pdf', 'application/pdf');
    expect(seen!.headers!['response-content-disposition']).not.toContain('"a"');
    expect(seen!.headers!['response-content-disposition']).toMatch(/^attachment; filename="[^"]*"/);
  });

  it('getPresignedDownloadUrl refuses a non-allowlisted caller type (PO-147-F2)', async () => {
    let seen: { object: string; headers?: Record<string, string> } | null = null;
    const { service } = makeService((c) => (seen = c));
    // text/html and image/svg+xml would let a stored object render as a page on
    // the app's site — neither is in INLINE_TYPES, so the helper must degrade to octet-stream.
    await service.getPresignedDownloadUrl('documents/ws1/x.html', 3600, 'evil.html', 'text/html');
    expect(seen!.headers!['response-content-type']).toBe('application/octet-stream');
    await service.getPresignedDownloadUrl('documents/ws1/x.svg', 3600, 'evil.svg', 'image/svg+xml');
    expect(seen!.headers!['response-content-type']).toBe('application/octet-stream');
    // an allowlisted inline type still passes through
    await service.getPresignedDownloadUrl('documents/ws1/x.pdf', 3600, 'ok.pdf', 'application/pdf');
    expect(seen!.headers!['response-content-type']).toBe('application/pdf');
  });

  it('getPresignedUploadUrl returns the plain presigned PUT (no fake maxBytes param)', async () => {
    const { service, presignedPutObject } = makeService(() => {});
    const url = await service.getPresignedUploadUrl(
      'documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf',
      3600,
    );
    expect(presignedPutObject).toHaveBeenCalledTimes(1);
    // A SigV4-signed PUT ignores unknown query params: appending a size here
    // would be decorative, so the helper must not do it.
    expect(url).not.toContain('maxBytes');
  });
});
