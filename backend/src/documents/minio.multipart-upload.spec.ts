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
    const bytes = Buffer.alloc(64 * 1024 * 1024 + 1);

    await expect(service.uploadObject('large.pdf', bytes, bytes.length)).resolves.toEqual({
      etag: 'complete',
    });
    expect(putObject).toHaveBeenCalledWith(
      'project-ops-documents',
      'large.pdf',
      bytes,
      bytes.length,
      undefined,
    );
  });
});
