import { Logger, ForbiddenException } from '@nestjs/common';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';

/**
 * Task 865419ec H2: the documents controller wrapped MinIO presign / confirm
 * failures in `InternalServerErrorException(error.message)`, echoing the raw
 * error (which can carry a presigned URL with a live signature) to the caller.
 * Now: a fixed message goes out, the redacted detail goes to the log only, and
 * real HTTP exceptions (e.g. the 403 for a foreign key) still pass through.
 */

const SECRET_URL =
  'https://minio.example.com/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123&keep=1';

function makeController() {
  const service = {
    generatePresignedUploadUrl: jest.fn(),
    confirmUpload: jest.fn(),
  } as unknown as DocumentsService;
  const controller = new DocumentsController(service);
  const errSpy = jest
    .spyOn((controller as any).logger as Logger, 'error')
    .mockImplementation(() => undefined);
  return { controller, service, errSpy };
}

function logged(errSpy: jest.SpyInstance): string {
  return errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
}

describe('DocumentsController: upload errors never leak the raw error (H2)', () => {
  it('generate-upload-url failure -> fixed message, redacted log', async () => {
    const { controller, service, errSpy } = makeController();
    (service.generatePresignedUploadUrl as jest.Mock).mockRejectedValue(
      new Error(`presign failed ${SECRET_URL}`),
    );

    const res = await controller
      .generateUploadUrl('ws', {} as any, { projectId: 'p', fileName: 'a.pdf', fileSize: 1 } as any)
      .then(
        () => null,
        (e: any) => e,
      );

    expect(res).not.toBeNull();
    expect(res.getResponse()).toEqual({
      statusCode: 500,
      message: 'upload could not be prepared',
      error: 'Internal Server Error',
    });
    expect(JSON.stringify(res.getResponse())).not.toContain('deadbeef');
    expect(logged(errSpy)).not.toContain('deadbeef');
    expect(logged(errSpy)).not.toContain('AKIA123');
  });

  it('confirm-upload failure -> fixed message, redacted log', async () => {
    const { controller, service, errSpy } = makeController();
    (service.confirmUpload as jest.Mock).mockRejectedValue(new Error(`boom ${SECRET_URL}`));

    const res = await controller
      .confirmUpload(
        'ws',
        {} as any,
        {
          projectId: 'p',
          fileName: 'a.pdf',
          fileSize: 1,
          mimeType: 'application/pdf',
          storagePath: 'k',
        } as any,
      )
      .then(
        () => null,
        (e: any) => e,
      );

    expect(res.getResponse()).toEqual({
      statusCode: 500,
      message: 'upload could not be confirmed',
      error: 'Internal Server Error',
    });
    expect(JSON.stringify(res.getResponse())).not.toContain('deadbeef');
    expect(logged(errSpy)).not.toContain('deadbeef');
  });

  it('a real HTTP exception from confirm-upload (403) still passes through', async () => {
    const { controller, service, errSpy } = makeController();
    (service.confirmUpload as jest.Mock).mockRejectedValue(new ForbiddenException('not yours'));

    const res = await controller
      .confirmUpload(
        'ws',
        {} as any,
        {
          projectId: 'p',
          fileName: 'a.pdf',
          fileSize: 1,
          mimeType: 'application/pdf',
          storagePath: 'k',
        } as any,
      )
      .then(
        () => null,
        (e: any) => e,
      );

    expect(res).toBeInstanceOf(ForbiddenException);
    expect(res.getStatus()).toBe(403);
    expect(errSpy).not.toHaveBeenCalled();
  });
});
