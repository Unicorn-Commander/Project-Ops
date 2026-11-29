import { Logger } from '@nestjs/common';
import * as Minio from 'minio';
import { MinioService } from './minio.service';

/**
 * PO146-R2-3: every MinIO failure log in minio.service.ts must go through
 * redactError — a MinIO/S3 error can quote a presigned URL (live signature) or
 * a DSN. The methods still rethrow the original error (response behavior is
 * unchanged); only the log line is redacted.
 */

const SECRET = 'https://minio.example.com/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123';

function makeService() {
  // PO-SEAT-3: the redaction tests exercise the configured-storage path.
  const config = {
    get: (k: string, d?: string) =>
      k === 'MINIO_ACCESS_KEY' || k === 'MINIO_SECRET_KEY' ? 'test-credential' : d,
  } as any;
  const service = new MinioService(config);
  const errSpy = jest
    .spyOn((service as any).logger as Logger, 'error')
    .mockImplementation(() => undefined);
  return { service, errSpy };
}

function logged(errSpy: jest.SpyInstance): string {
  return errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
}

async function expectRedacted(errSpy: jest.SpyInstance, fn: () => Promise<unknown>) {
  await expect(fn()).rejects.toThrow('secret-bearing failure');
  const out = logged(errSpy);
  expect(out).not.toContain('deadbeef');
  expect(out).not.toContain('AKIA123');
  expect(out).not.toContain('s3cret');
}

describe('MinioService: failure logs are redacted (PO146-R2-3)', () => {
  function mockMethod(name: string) {
    jest
      .spyOn(Minio.Client.prototype as any, name)
      .mockRejectedValue(new Error(`secret-bearing failure ${SECRET} password=s3cret`));
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('onModuleInit (bucketExists) — swallowed at boot, logged redacted', async () => {
    const { service, errSpy } = makeService();
    mockMethod('bucketExists');
    await service.onModuleInit();
    const out = logged(errSpy);
    expect(out).toContain('Failed to initialize MinIO');
    expect(out).not.toContain('deadbeef');
    expect(out).not.toContain('AKIA123');
    expect(out).not.toContain('s3cret');
  });

  it('deleteObject (removeObject)', async () => {
    const { service, errSpy } = makeService();
    mockMethod('removeObject');
    await expectRedacted(errSpy, () => service.deleteObject('k'));
  });

  it('uploadObject (putObject)', async () => {
    const { service, errSpy } = makeService();
    mockMethod('putObject');
    await expectRedacted(errSpy, () => service.uploadObject('k', Buffer.from('x')));
  });

  it('getObjectStream (getObject)', async () => {
    const { service, errSpy } = makeService();
    mockMethod('getObject');
    await expectRedacted(errSpy, () => service.getObjectStream('k'));
  });

  it('getObjectStat (statObject)', async () => {
    const { service, errSpy } = makeService();
    mockMethod('statObject');
    await expectRedacted(errSpy, () => service.getObjectStat('k'));
  });
});
