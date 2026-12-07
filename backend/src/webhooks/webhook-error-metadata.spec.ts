import { webhookErrorMetadata } from './webhook-error-metadata';

describe('webhookErrorMetadata', () => {
  it.each([
    'PrismaClientKnownRequestError',
    'PrismaClientUnknownRequestError',
    'PrismaClientValidationError',
    'PrismaClientInitializationError',
    'AxiosError',
    'TimeoutError',
    'AbortError',
    'Error',
    'TypeError',
    'RangeError',
  ])('maps the known constructor %s to its fixed label', (name) => {
    class KnownError extends Error {}
    Object.defineProperty(KnownError, 'name', { value: name });
    expect(webhookErrorMetadata(new KnownError('private'))).toBe(`class=${name}`);
  });

  it('PO-SILENT-2 r3 1: maps a payload constructor name to OtherError', () => {
    class PRIVATE_PAYLOAD_MARKER extends Error {}
    const error = Object.assign(new PRIVATE_PAYLOAD_MARKER('private'), { code: 'P2002' });
    expect(webhookErrorMetadata(error)).toBe('class=OtherError, code=P2002');
  });

  it('keeps only the error class and a valid Prisma code', () => {
    expect(webhookErrorMetadata(Object.assign(new TypeError('private'), { code: 'P2002' }))).toBe(
      'class=TypeError, code=P2002',
    );
  });

  it.each([null, undefined, 'private', { message: 'private', name: 'private' }])(
    'does not stringify non-Error exceptions (%p)',
    (error) => {
      expect(webhookErrorMetadata(error)).toBe('class=OtherError');
    },
  );

  it('ignores arbitrary name, code and meta text', () => {
    const error = Object.assign(new Error('private'), {
      name: 'private',
      code: 'P2002 private',
      meta: { payload: 'private' },
    });
    expect(webhookErrorMetadata(error)).toBe('class=Error');
  });
});
