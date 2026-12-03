import { NotFoundException } from '@nestjs/common';
import { assertOrganizationInWorkspace } from './organization-scope';

/**
 * PO-CLIENT-PICK-1 (B3): the client (organization) filter may only name an
 * organization of the ACTIVE workspace. A miss is one generic 404 whose body
 * never echoes the id the caller passed.
 */
describe('assertOrganizationInWorkspace (PO-CLIENT-PICK-1 B3)', () => {
  const org = { findFirst: jest.fn() };
  const tx = { organization: org } as any;

  it('is the identity when no client is picked', async () => {
    await expect(assertOrganizationInWorkspace(tx, 'ws-a', undefined)).resolves.toBeUndefined();
    await expect(assertOrganizationInWorkspace(tx, 'ws-a', null)).resolves.toBeUndefined();
    expect(org.findFirst).not.toHaveBeenCalled();
  });

  it('accepts an organization of the requested workspace', async () => {
    org.findFirst.mockResolvedValueOnce({ id: 'org-1' });
    await expect(assertOrganizationInWorkspace(tx, 'ws-a', 'org-1')).resolves.toBeUndefined();
    expect(org.findFirst).toHaveBeenCalledWith({
      where: { id: 'org-1', workspaceId: 'ws-a' },
      select: { id: true },
    });
  });

  it('404s with one generic body when the organization is not in this workspace', async () => {
    org.findFirst.mockResolvedValueOnce(null);
    await expect(assertOrganizationInWorkspace(tx, 'ws-a', 'org-foreign')).rejects.toMatchObject({
      status: 404,
      message: 'Organization not found',
    });
    await expect(assertOrganizationInWorkspace(tx, 'ws-a', 'org-foreign')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
