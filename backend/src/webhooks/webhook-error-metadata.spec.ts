import { webhookErrorMetadata } from './webhook-error-metadata';

describe('webhookErrorMetadata', () => {
  it('keeps only the error class and a valid Prisma code', () => {
    expect(webhookErrorMetadata(Object.assign(new TypeError('private'), { code: 'P2002' }))).toBe(
      'class=TypeError, code=P2002',
    );
  });

  it.each([null, undefined, 'private', { message: 'private', name: 'private' }])(
    'does not stringify non-Error exceptions (%p)',
    (error) => {
      expect(webhookErrorMetadata(error)).toBe('class=UnknownError');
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
