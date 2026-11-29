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
    const policies: any[] = [];
    const newPostPolicy = jest.fn(() => {
      const policy: any = { formData: {}, conditions: [] as unknown[][] };
      policy.setBucket = (b: string) => {
        policy.conditions.push(['eq', '$bucket', b]);
        policy.formData.bucket = b;
      };
      policy.setKey = (k: string) => {
        policy.conditions.push(['eq', '$key', k]);
        policy.formData.key = k;
      };
      policy.setExpires = (d: Date) => {
        policy.expiration = d;
      };
      policy.setContentLengthRange = (min: number, max: number) => {
        policy.conditions.push(['content-length-range', min, max]);
      };
      policies.push(policy);
      return policy;
    });
    const presignedPostPolicy = jest.fn(async (policy: any) => ({
      postURL: 'https://storage.example.com/bkt',
      formData: { ...policy.formData, policy: 'b64policy', 'x-amz-signature': 'sig' },
    }));
    const client = { presignedGetObject, newPostPolicy, presignedPostPolicy } as any;
    const service = new MinioService({
      get: (key: string, fallback: string) =>
        key === 'MINIO_BUCKET_NAME'
          ? 'bkt'
          : key === 'MINIO_ACCESS_KEY' || key === 'MINIO_SECRET_KEY'
            ? 'test-credential'
            : fallback,
    } as any);
    (service as any).signingClient = client;
    return { service, presignedGetObject, presignedPostPolicy, policies };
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

  it('getPresignedUploadPost signs a POST policy: exact key, bucket, expiry and content-length-range', async () => {
    const { service, presignedPostPolicy, policies } = makeService(() => {});
    const key = 'documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf';
    const before = Date.now();

    const upload = await service.getPresignedUploadPost(key, 4096, 3600);

    expect(presignedPostPolicy).toHaveBeenCalledTimes(1);
    const policy = policies[0];
    // PO-UP-1: storage enforces the byte range; nothing larger can be stored.
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['eq', '$bucket', 'bkt'],
        ['eq', '$key', key],
        ['content-length-range', 4096, 4096],
      ]),
    );
    const ttl = policy.expiration.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(3600_000);
    expect(ttl).toBeLessThan(3600_000 + 5_000);
    expect(upload.url).toBe('https://storage.example.com/bkt');
    expect(upload.fields).toMatchObject({ key, bucket: 'bkt', policy: 'b64policy' });
  });

  it('refuses to sign a range for a size that is not a positive whole number (PO156-R2-P3-3)', async () => {
    const { service, presignedPostPolicy } = makeService(() => {});
    for (const size of [0, -1, 1.5, NaN, Infinity]) {
      await expect(service.getPresignedUploadPost('documents/ws1/a.pdf', size)).rejects.toThrow(
        'upload policy size',
      );
    }
    expect(presignedPostPolicy).not.toHaveBeenCalled();
  });

  it('there is no presigned PUT helper left (a PUT signature cannot cap the size)', () => {
    const { service } = makeService(() => {});
    expect((service as any).getPresignedUploadUrl).toBeUndefined();
  });

  it('the REAL minio client signs the range into the policy document (offline, no network)', async () => {
    const service = new MinioService({
      get: (key: string, fallback: string) =>
        (
          ({
            MINIO_BUCKET_NAME: 'bkt',
            MINIO_PUBLIC_ENDPOINT: 'storage.example.com',
            MINIO_ACCESS_KEY: 'test-credential',
            MINIO_SECRET_KEY: 'test-credential',
          }) as Record<string, string>
        )[key] ?? fallback,
    } as any);
    const key = 'documents/ws1/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf';

    const upload = await service.getPresignedUploadPost(key, 4096, 3600);

    expect(new URL(upload.url).hostname).toBe('storage.example.com');
    expect(upload.fields.key).toBe(key);
    expect(upload.fields['x-amz-signature']).toMatch(/^[0-9a-f]{64}$/);
    // The signed policy is what storage evaluates: it must carry the exact
    // key, the bucket and the byte range, so none of them can be changed
    // without breaking the signature.
    const policy = JSON.parse(Buffer.from(upload.fields.policy, 'base64').toString('utf8'));
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['eq', '$key', key],
        ['eq', '$bucket', 'bkt'],
        ['content-length-range', 4096, 4096],
      ]),
    );
    expect(new Date(policy.expiration).getTime()).toBeGreaterThan(Date.now() + 3500_000);
  });
});
