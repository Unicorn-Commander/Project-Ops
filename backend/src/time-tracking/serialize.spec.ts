import { UserRole } from '@prisma/client';
import { serializeTimeEntry } from './serialize';

describe('serializeTimeEntry billing state (MONEY-A r3 P2-A)', () => {
  it.each([UserRole.ADMIN, UserRole.CLIENT])(
    'maps a claim to billed:false, no token, pending for %s',
    (role) => {
      const out = serializeTimeEntry({ billed: true, invoiceRef: 'claim:abc:ao:x' }, role);
      expect(out).toMatchObject({ billed: false, invoiceRef: null, billingState: 'pending' });
    },
  );

  it('keeps a real invoice as billed and an unbilled entry as unbilled', () => {
    expect(serializeTimeEntry({ billed: true, invoiceRef: 'inv-1' }, UserRole.ADMIN)).toMatchObject(
      {
        billed: true,
        invoiceRef: 'inv-1',
        billingState: 'billed',
      },
    );
    expect(serializeTimeEntry({ billed: false, invoiceRef: null }, UserRole.ADMIN)).toMatchObject({
      billed: false,
      billingState: 'unbilled',
    });
  });
});
