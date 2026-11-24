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

  it('getPresignedUploadUrl returns the plain presigned PUT when no cap is requested', async () => {
    const { service, presignedPutObject } = makeService(() => {});
    const url = await service.getPresignedUploadUrl(
      'documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf',
      3600,
    );
    expect(presignedPutObject).toHaveBeenCalledTimes(1);
    expect(url).not.toContain('maxBytes');
  });

  it('getPresignedUploadUrl re-signs a real x-amz-max-bytes cap into the query', async () => {
    // The fake signing client returns a URL with a REAL SigV4 query (no
    // signature), so the re-signing path exercises the canonical-request math
    // end to end and the result carries the cap with a fresh signature.
    const presignedPutObject = jest.fn(async () =>
      'https://storage.example.com/documents/ws1/x.pdf' +
      '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
      '&X-Amz-Credential=AK%2F20261124%2Fus-east-1%2Fs3%2Faws4_request' +
      '&X-Amz-Date=20261124T000000Z' +
      '&X-Amz-Expires=3600' +
      '&X-Amz-SignedHeaders=host',
    );
    const client = { presignedGetObject: jest.fn(), presignedPutObject } as any;
    const service = new MinioService({
      get: (key: string, fallback: string) =>
        key === 'MINIO_BUCKET_NAME'
          ? 'bkt'
          : key === 'MINIO_SECRET_KEY'
            ? 'topsecret'
            : fallback,
    } as any);
    (service as any).signingClient = client;

    const url = await service.getPresignedUploadUrl('documents/ws1/x.pdf', 3600, 104857600);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('x-amz-max-bytes')).toBe('104857600');
    const sig = parsed.searchParams.get('X-Amz-Signature');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    // Re-signing must not corrupt the original signed params.
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      'AK/20261124/us-east-1/s3/aws4_request',
    );
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(parsed.searchParams.get('X-Amz-Date')).toBe('20261124T000000Z');
  });

  it('getPresignedUploadUrl degrades to the plain URL when the shape is unexpected', async () => {
    const presignedPutObject = jest.fn(async () => 'https://storage.example.com/x?weird');
    const service = new MinioService({
      get: (key: string, fallback: string) =>
        key === 'MINIO_BUCKET_NAME' ? 'bkt' : fallback,
    } as any);
    (service as any).signingClient = {
      presignedGetObject: jest.fn(),
      presignedPutObject,
    } as any;
    const url = await service.getPresignedUploadUrl('x', 3600, 10);
    expect(url).toBe('https://storage.example.com/x?weird');
  });
});
