import { HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { User, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { AuthModule } from './auth.module';
import { AuthService, INVALID_CREDENTIALS_MESSAGE } from './auth.service';
import { LoginAttemptLimiter, LOGIN_ACCOUNT_LIMIT_MESSAGE } from './login-attempt-limiter';

/**
 * PO-BF-1/2/3 at the service: every refused password sign-in carries the one
 * text, pays one bcrypt compare at the stored cost (a dummy hash when the row
 * has none, so the response time is no existence oracle), and the per-account
 * limiter runs before the user lookup.
 */
describe('AuthService.login refusals (PO-BF)', () => {
  let rows: Record<string, Partial<User>>;
  const calls: string[] = [];

  function build() {
    const users = {
      findByEmail: jest.fn(async (email: string) => {
        calls.push('lookup');
        return (rows[email] as User) ?? null;
      }),
      updateLastLogin: jest.fn(async () => undefined),
    };
    const limiter = {
      consume: jest.fn(async () => void calls.push('consume')),
      reset: jest.fn(async () => void calls.push('reset')),
    };
    const membership = { listActiveWorkspaces: jest.fn(async () => []) };
    const auth = new AuthService(
      users as any,
      new JwtService({ secret: 'login-spec-only' }),
      new ConfigService({}),
      {} as any,
      {} as any,
      membership as any,
      limiter as unknown as LoginAttemptLimiter,
    );
    return { auth, limiter, users };
  }

  const reason = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: unknown) => (e instanceof HttpException ? `${e.getStatus()} ${e.message}` : String(e)),
    );

  beforeAll(async () => {
    const hash = await bcrypt.hash('Example-Password-1', 10);
    const base = { isActive: true, role: UserRole.STAFF, keycloakId: null, tokenVersion: 0 };
    rows = {
      'ada@example.com': { ...base, id: 'u-1', email: 'ada@example.com', password: hash },
      'sso@example.com': { ...base, id: 'u-2', email: 'sso@example.com', password: null },
      'off@example.com': {
        ...base,
        id: 'u-3',
        email: 'off@example.com',
        password: hash,
        isActive: false,
      },
    };
  });

  beforeEach(() => {
    calls.length = 0;
  });

  it.each([
    ['an unknown email', 'nobody@example.com', 'Example-Password-1'],
    ['an SSO-only row with no password', 'sso@example.com', 'Example-Password-1'],
    ['an inactive row', 'off@example.com', 'Example-Password-1'],
    ['a wrong password', 'ada@example.com', 'Wrong-Password-1'],
  ])('refuses %s with the one text', async (_label, email, password) => {
    const { auth } = build();
    await expect(reason(auth.login({ email, password }))).resolves.toBe(
      `401 ${INVALID_CREDENTIALS_MESSAGE}`,
    );
    expect(calls).toEqual(['consume', 'lookup']);
  });

  it('spends a full bcrypt compare on a row with no hash to check', async () => {
    const { auth } = build();
    const stored = rows['ada@example.com'].password!;
    await auth.login({ email: 'nobody@example.com', password: 'x' }).catch(() => undefined);
    const time = async (fn: () => Promise<unknown>) => {
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = process.hrtime.bigint();
        await fn().catch(() => undefined);
        samples.push(Number(process.hrtime.bigint() - start) / 1e6);
      }
      return samples.sort((a, b) => a - b)[1];
    };
    const oneCompare = await time(() => bcrypt.compare('Wrong-Password-1', stored));
    for (const email of ['nobody@example.com', 'sso@example.com', 'off@example.com']) {
      const refused = await time(() => auth.login({ email, password: 'Example-Password-1' }));
      // Without the dummy compare these refusals return in well under 1 ms.
      expect(refused).toBeGreaterThan(oneCompare * 0.5);
    }
  });

  it('counts the attempt before the lookup and clears it on success', async () => {
    const { auth } = build();
    const session = await auth.login({ email: 'ada@example.com', password: 'Example-Password-1' });
    expect(typeof session.access_token).toBe('string');
    expect(calls).toEqual(['consume', 'lookup', 'reset']);
  });

  it('stops at the limiter with no lookup', async () => {
    const { auth, limiter } = build();
    limiter.consume.mockRejectedValueOnce(new HttpException(LOGIN_ACCOUNT_LIMIT_MESSAGE, 429));
    await expect(
      reason(auth.login({ email: 'ada@example.com', password: 'Example-Password-1' })),
    ).resolves.toBe(`429 ${LOGIN_ACCOUNT_LIMIT_MESSAGE}`);
    expect(calls).toEqual([]);
  });

  it('AuthModule provides the limiter, so production never runs without it', () => {
    const providers = Reflect.getMetadata('providers', AuthModule) as unknown[];
    expect(providers).toContain(LoginAttemptLimiter);
  });

  it('never refuses with the old SSO-only text', async () => {
    const { auth } = build();
    const err = await auth
      .login({ email: 'sso@example.com', password: 'Example-Password-1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as Error).message).not.toMatch(/not set/i);
  });
});
