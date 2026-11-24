import { HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { AuthService } from '../../../src/auth/auth.service';
import {
  LOGIN_ACCOUNT_LIMIT_MESSAGE,
  LOGIN_ACCOUNT_MAX_ATTEMPTS,
  LoginAttemptLimiter,
  loginAccountKey,
} from '../../../src/auth/login-attempt-limiter';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;
const DOMAIN = '@login-limit.example.com';
const PASSWORD = 'Example-Password-1';

/**
 * PO-BF-1..3 on real PostgreSQL as the non-bypass application role: the
 * per-account counter is shared state in the database (not process memory),
 * a registered and an unknown email are limited and refused alike, a
 * successful sign-in clears the counter, and an expired window starts over.
 */
suite('PO-BF per-account sign-in limit, real PostgreSQL', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  function build(db: PrismaService): AuthService {
    const config = new ConfigService({ PROJECT_OPS_TENANCY_ENABLED: 'false' });
    const users = new UsersService(db);
    const membership = new MembershipService(db, config);
    return new AuthService(
      users,
      new JwtService({ secret: 'login-limit-spec-only' }),
      config,
      db,
      {} as any,
      membership,
      new LoginAttemptLimiter(db),
    );
  }

  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: unknown) =>
        e instanceof HttpException ? `${e.getStatus()} ${e.message}` : `error ${String(e)}`,
    );

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();
    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
    await admin.user.create({
      data: {
        email: `ada${DOMAIN}`,
        username: `ada-login-limit`,
        firstName: 'Ada',
        lastName: 'Example',
        role: UserRole.STAFF,
        password: await bcrypt.hash(PASSWORD, 10),
      },
    });
    await admin.user.create({
      data: {
        email: `sso${DOMAIN}`,
        username: `sso-login-limit`,
        firstName: 'Sam',
        lastName: 'Example',
        role: UserRole.STAFF,
        keycloakId: 'kc-login-limit-example',
      },
    });
  });

  afterAll(async () => {
    const keys = ['ada', 'sso', 'nobody', 'reset'].map((n) => loginAccountKey(`${n}${DOMAIN}`));
    await admin?.loginAttemptWindow.deleteMany({ where: { accountKey: { in: keys } } });
    await admin?.user.deleteMany({ where: { email: { endsWith: DOMAIN, mode: 'insensitive' } } });
    await prisma?.$disconnect();
    await admin?.$disconnect();
    process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it('refuses an unknown email, an SSO-only row and a wrong password with one text', async () => {
    const auth = build(prisma);
    const results = await Promise.all([
      outcome(auth.login({ email: `nobody${DOMAIN}`, password: PASSWORD })),
      outcome(auth.login({ email: `sso${DOMAIN}`, password: PASSWORD })),
      outcome(auth.login({ email: `ada${DOMAIN}`, password: 'Wrong-Password-1' })),
    ]);
    expect(results).toEqual(Array(3).fill('401 Invalid credentials'));
  });

  it('caps attempts per account, for registered and unknown emails alike', async () => {
    // A fresh service (as after a restart, or on another replica) still sees
    // the counts the first test wrote: the store is the database.
    const auth = build(prisma);
    for (const name of ['ada', 'nobody']) {
      const email = `${name}${DOMAIN}`;
      const seen: string[] = [];
      for (let i = 0; i < LOGIN_ACCOUNT_MAX_ATTEMPTS + 2; i++) {
        seen.push(await outcome(auth.login({ email, password: 'Wrong-Password-1' })));
      }
      // One attempt per account was already spent by the first test.
      expect(seen.slice(0, LOGIN_ACCOUNT_MAX_ATTEMPTS - 1)).toEqual(
        Array(LOGIN_ACCOUNT_MAX_ATTEMPTS - 1).fill('401 Invalid credentials'),
      );
      expect(seen.slice(LOGIN_ACCOUNT_MAX_ATTEMPTS - 1)).toEqual(
        Array(3).fill(`429 ${LOGIN_ACCOUNT_LIMIT_MESSAGE}`),
      );
    }
    // The right password does not get past the ceiling either, and a
    // case variant of the email is the same account.
    await expect(outcome(auth.login({ email: `ADA${DOMAIN}`, password: PASSWORD }))).resolves.toBe(
      `429 ${LOGIN_ACCOUNT_LIMIT_MESSAGE}`,
    );
    const rows = await admin.loginAttemptWindow.findMany({
      where: { accountKey: { in: [loginAccountKey(`ada${DOMAIN}`)] } },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].accountKey).not.toContain('@');
  });

  it('starts over once the window has passed, and a success clears the count', async () => {
    const auth = build(prisma);
    await admin.loginAttemptWindow.update({
      where: { accountKey: loginAccountKey(`ada${DOMAIN}`) },
      data: { windowStart: new Date(Date.now() - 16 * 60 * 1000) },
    });
    const session = await auth.login({ email: `ada${DOMAIN}`, password: PASSWORD });
    expect(typeof session.access_token).toBe('string');
    await expect(
      admin.loginAttemptWindow.findUnique({
        where: { accountKey: loginAccountKey(`ada${DOMAIN}`) },
      }),
    ).resolves.toBeNull();
    await expect(
      auth.login({ email: `ada${DOMAIN}`, password: 'Wrong-Password-1' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
