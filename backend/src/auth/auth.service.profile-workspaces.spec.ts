import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { User } from '@prisma/client';
import { AuthService } from './auth.service';

const WS_A = '0190a000-7e57-7000-8000-00000000000a';
const WS_B = '0190a000-7e57-7000-8000-00000000000b';

function entry(workspaceId: string, slug: string, isDefault: boolean) {
  return { workspaceId, slug, displayName: slug, role: 'MEMBER', isDefault };
}

function build() {
  const membership = {
    listActiveWorkspaces: jest.fn(async () => [entry(WS_A, 'a', true), entry(WS_B, 'b', false)]),
  };
  return new AuthService(
    {} as any,
    new JwtService({ secret: 'profile-spec-only' }),
    new ConfigService({}),
    {} as any,
    {} as any,
    membership as any,
    undefined as any,
  );
}

const base = { id: 'u-1', email: 'ada@example.com', username: 'ada', role: 'STAFF' } as User;

describe('PO-AGG-1 /auth/profile workspaces for a bound credential', () => {
  it('a PAT bound to A does not see B', async () => {
    const out = await build().getProfile({ ...base, __workspaceClaim: WS_A } as any);
    expect(out.workspaces.map((w) => w.workspaceId)).toEqual([WS_A]);
  });

  it('a federated token bound to A does not see B', async () => {
    const out = await build().getProfile({
      ...base,
      __workspaceClaim: WS_A,
      __invitationSession: false,
    } as any);
    expect(out.workspaces.map((w) => w.workspaceId)).toEqual([WS_A]);
  });

  it('a session lists both', async () => {
    const out = await build().getProfile({ ...base, __invitationSession: true } as any);
    expect(out.workspaces.map((w) => w.workspaceId)).toEqual([WS_A, WS_B]);
  });

  it('a session carrying a workspace claim still lists both', async () => {
    const out = await build().getProfile({
      ...base,
      __invitationSession: true,
      __workspaceClaim: WS_A,
    } as any);
    expect(out.workspaces).toHaveLength(2);
  });
});
