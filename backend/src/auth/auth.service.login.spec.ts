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
 * limiter is checked before the user lookup, keyed on (email, client IP),
 * and fed by failures only (PO157-R2-B3-2).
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
      assertAllowed: jest.fn(async () => void calls.push('check')),
      recordFailure: jest.fn(async () => void calls.push('failure')),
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
    const { auth, limiter } = build();
    await expect(reason(auth.login({ email, password }, '203.0.113.7'))).resolves.toBe(
      `401 ${INVALID_CREDENTIALS_MESSAGE}`,
    );
    expect(calls).toEqual(['check', 'lookup', 'failure']);
    expect(limiter.recordFailure).toHaveBeenCalledWith(email, '203.0.113.7');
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

  it('checks before the lookup, counts no success, and clears on success', async () => {
    const { auth, limiter } = build();
    const session = await auth.login(
      { email: 'ada@example.com', password: 'Example-Password-1' },
      '203.0.113.7',
    );
    expect(typeof session.access_token).toBe('string');
    expect(calls).toEqual(['check', 'lookup', 'reset']);
    expect(limiter.assertAllowed).toHaveBeenCalledWith('ada@example.com', '203.0.113.7');
    expect(limiter.reset).toHaveBeenCalledWith('ada@example.com', '203.0.113.7');
  });

  it('stops at the limiter with no lookup', async () => {
    const { auth, limiter } = build();
    limiter.assertAllowed.mockRejectedValueOnce(
      new HttpException(LOGIN_ACCOUNT_LIMIT_MESSAGE, 429),
    );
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

  it('an SSO-linked row with the right password gets the wrong-password body (B3-2b)', async () => {
    const { auth, limiter } = build();
    rows['linked@example.com'] = {
      ...rows['ada@example.com'],
      id: 'u-4',
      email: 'linked@example.com',
      keycloakId: 'kc-linked-example',
      localLoginAllowed: false,
    };
    const body = async (email: string, password: string) => {
      const err = await auth.login({ email, password }, '203.0.113.7').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      return {
        status: (err as HttpException).getStatus(),
        body: (err as HttpException).getResponse(),
      };
    };
    const linked = await body('linked@example.com', 'Example-Password-1');
    const wrong = await body('ada@example.com', 'Wrong-Password-1');
    expect(linked).toEqual(wrong);
    expect(JSON.stringify(linked)).not.toMatch(/single sign-on/i);
    expect(limiter.recordFailure).toHaveBeenCalledWith('linked@example.com', '203.0.113.7');
    expect(limiter.reset).not.toHaveBeenCalled();
  });
});

describe('AuthController.login client IP (PO157-R2-B3-2)', () => {
  // The per-account key uses the throttler's IP source: forwarded headers
  // count only when the socket peer is a trusted proxy.
  it('passes the throttler-trusted client IP to the service', async () => {
    const { AuthController } = await import('./auth.controller');
    const login = jest.fn(async () => ({}));
    const controller = new AuthController({ login } as any, {} as any);
    const viaProxy = {
      socket: { remoteAddress: '10.0.0.5' },
      headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.5' },
    };
    const direct = {
      socket: { remoteAddress: '198.51.100.9' },
      headers: { 'x-forwarded-for': '203.0.113.7' },
    };
    const dto = { email: 'ada@example.com', password: 'x' };
    await controller.login(dto, viaProxy);
    await controller.login(dto, direct);
    expect(login).toHaveBeenNthCalledWith(1, dto, '203.0.113.7');
    expect(login).toHaveBeenNthCalledWith(2, dto, '198.51.100.9');
  });
});
