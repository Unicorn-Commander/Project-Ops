import { MinioService } from './minio.service';

describe('MinioService large document uploads', () => {
  it('accepts an upload above the default multipart threshold through the storage client', async () => {
    const config = {
      get: (key: string, fallback?: string) =>
        key === 'MINIO_ACCESS_KEY' || key === 'MINIO_SECRET_KEY' ? 'test-credential' : fallback,
    } as any;
    const service = new MinioService(config);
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
