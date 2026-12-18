import { MinioService } from './minio.service';
import { MAX_FILE_SIZE } from './document-keys';

describe('MinioService upload client configuration', () => {
  it('keeps accepted document uploads below the MinIO multipart threshold', async () => {
    const config = {
      get: (key: string, fallback?: string) =>
        key === 'MINIO_ACCESS_KEY' || key === 'MINIO_SECRET_KEY' ? 'test-credential' : fallback,
    } as any;
    const service = new MinioService(config);
    expect((service as any).minioClient.partSize).toBeGreaterThan(MAX_FILE_SIZE);

    const putObject = jest
      .spyOn((service as any).minioClient, 'putObject')
      .mockResolvedValue({ etag: 'complete' });
    // The object client receives a small stand-in payload while `size` carries
    // the multipart-boundary value. This exercises the service's large-object
    // call path without allocating and retaining a 64 MiB fixture in Jest.
    const bytes = Buffer.from('generated payload');
    const size = 64 * 1024 * 1024 + 1;

    await expect(service.uploadObject('large.pdf', bytes, size)).resolves.toEqual({
      etag: 'complete',
    });
    expect(putObject).toHaveBeenCalledWith(
      'project-ops-documents',
      'large.pdf',
      bytes,
      size,
      undefined,
    );
    putObject.mockClear();
  });
});
