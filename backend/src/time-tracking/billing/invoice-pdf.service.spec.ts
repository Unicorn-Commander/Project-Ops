import { InvoicePdfService } from './invoice-pdf.service';
import type { AssembledDraft } from './billable-draft.assembler';

/**
 * F90: the draft-invoice preview is a one-time download returned to the
 * requester in the UI (never emailed), so its presigned URL must carry a SHORT
 * expiry. A 7-day signed URL only widens the exposure window. The expiry is a
 * named constant (1 hour) so a future caller that documents a longer need is an
 * explicit, reviewable change rather than a magic number.
 */
describe('InvoicePdfService preview URL TTL (F90)', () => {
  function makeService() {
    const getPresignedDownloadUrl = jest.fn(
      async (_objectKey: string, _expirySeconds: number, _fileName: string, _contentType: string) =>
        'https://files.example.com/preview.pdf',
    );
    const uploadObject = jest.fn(async () => undefined);
    const minio = { getPresignedDownloadUrl, uploadObject } as any;
    return { service: new InvoicePdfService(minio), getPresignedDownloadUrl, uploadObject };
  }

  const draft: AssembledDraft = {
    currency: 'USD',
    lineItems: [
      { description: 'Work', quantity: '1', unitPrice: '100', amount: '100', sourceRefs: ['t1'] },
    ],
    total: '100',
    sourceIds: ['t1'],
    entryCount: 1,
  };
  const header = {
    fromName: 'Example Corp',
    customerName: 'Client Co',
    customerEmail: 'client@example.com',
    projectLabel: 'P-00001 — Demo',
    periodLabel: 'All approved, unbilled',
    externalRef: 'ref-123',
  };

  it('passes the one-hour (3600 s) expiry to the presigner, not seven days', async () => {
    const { service, getPresignedDownloadUrl } = makeService();
    await service.renderAndStore('ws-1', draft, header);

    expect(getPresignedDownloadUrl).toHaveBeenCalledTimes(1);
    const [objectKey, expirySeconds, fileName, contentType] = getPresignedDownloadUrl.mock.calls[0];
    expect(objectKey).toBe('time-tracking/drafts/ws-1/ref-123.pdf');
    expect(expirySeconds).toBe(3600);
    expect(expirySeconds).not.toBe(7 * 24 * 3600);
    expect(fileName).toBe('ref-123.pdf');
    expect(contentType).toBe('application/pdf');
  });

  it('keeps the expiry as the named one-hour constant', () => {
    expect(InvoicePdfService.PREVIEW_URL_TTL_SECONDS).toBe(3600);
  });
});
