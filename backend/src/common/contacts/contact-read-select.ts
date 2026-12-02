/**
 * PO-INVTOK-1/2: `CONTACT_READ_SCALAR_SELECT` keeps the live client-portal
 * invitation token OUT of every Contact read. A plaintext `invitationToken`
 * on a Contact row is a live credential: the client-portal invite UI renders a
 * copy-link, and any workspace member reading a pending contact could otherwise
 * take that invite and sign in as the client. Prisma forbids combining `omit`
 * with `include`/`select` on one args object, so this shared constant is the
 * whitelist of scalar fields a read may return; it deliberately excludes
 * `invitationToken` (the only token/secret column on the Contact model).
 * Every service read that returns a Contact row to an API caller must spread
 * it into its `select` (including the read-backs of `update` and the soft
 * `remove`): they are reads to the caller even though they run after a write,
 * and only the write args themselves (`data:`) may carry the token. Full-row
 * internal reads (client-portal, documents) use it too, so the credential
 * never lands in an in-memory row that a future code path could return.
 */
export const CONTACT_READ_SCALAR_SELECT = {
  id: true,
  workspaceId: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  company: true,
  address: true,
  city: true,
  state: true,
  zipCode: true,
  taxId: true,
  notes: true,
  isActive: true,
  organizationId: true,
  userId: true,
  portalAccessEnabled: true,
  invitationSentAt: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const;
