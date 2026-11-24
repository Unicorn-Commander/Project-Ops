import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

/** Failed sign-ins allowed per (account, client IP) inside one window. */
export const LOGIN_ACCOUNT_MAX_ATTEMPTS = 10;
/** Length of the window, in seconds (15 minutes). */
export const LOGIN_ACCOUNT_WINDOW_SECONDS = 15 * 60;
/** One text for every account, registered or not (no existence oracle). */
export const LOGIN_ACCOUNT_LIMIT_MESSAGE = 'Too many sign-in attempts. Try again later.';

/**
 * SHA-256 hex of the trimmed, lower-cased email and the client IP. The
 * counter never stores the address or the IP in the clear.
 */
export function loginAccountKey(email: string, clientIp: string): string {
  const normalized = String(email ?? '')
    .trim()
    .toLowerCase();
  return createHash('sha256')
    .update(`${normalized}\n${String(clientIp ?? '').trim() || 'unknown'}`)
    .digest('hex');
}

/**
 * PO-BF-3: a per-account ceiling on POST /auth/login, next to the per-IP
 * throttler. The count lives in PostgreSQL, so it is shared by every replica
 * and survives a restart.
 *
 * PO157-R2-B3-2: the key is (email, client IP), not the email alone, so a
 * stranger cannot lock a real user out by spending the account's attempts
 * from somewhere else. Only FAILED attempts count. The client IP is the one
 * the per-IP throttler trusts (resolveClientIp: when the socket peer is a
 * proxy in TRUSTED_PROXY_CIDRS, the rightmost X-Forwarded-For hop that is not
 * a trusted proxy, as appended by Traefik; CF-Connecting-IP only with
 * TRUST_CF_CONNECTING_IP=true; otherwise the socket address). A client cannot
 * pick its own key with a forged header (PO157-R3-P2-1).
 *
 * Registered and unknown emails take the same path and get the same 429.
 */
@Injectable()
export class LoginAttemptLimiter {
  constructor(private readonly prisma: PrismaService) {}

  /** Throws 429 once this (account, IP) has used up its failures. */
  async assertAllowed(email: string, clientIp: string): Promise<void> {
    const key = loginAccountKey(email, clientIp);
    const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
      SELECT "attempts" FROM "login_attempt_windows"
      WHERE "accountKey" = ${key}
        AND "windowStart" > now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})`;
    if (Number(rows[0]?.attempts ?? 0) >= LOGIN_ACCOUNT_MAX_ATTEMPTS) {
      throw new HttpException(LOGIN_ACCOUNT_LIMIT_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Count one failed sign-in (one atomic upsert; an old window starts over). */
  async recordFailure(email: string, clientIp: string): Promise<void> {
    const key = loginAccountKey(email, clientIp);
    await this.prisma.$executeRaw`
      INSERT INTO "login_attempt_windows" ("accountKey", "windowStart", "attempts")
      VALUES (${key}, now(), 1)
      ON CONFLICT ("accountKey") DO UPDATE SET
        "attempts" = CASE
          WHEN "login_attempt_windows"."windowStart" <= now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})
          THEN 1 ELSE "login_attempt_windows"."attempts" + 1 END,
        "windowStart" = CASE
          WHEN "login_attempt_windows"."windowStart" <= now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})
          THEN now() ELSE "login_attempt_windows"."windowStart" END`;
  }

  /** Clear this (account, IP) counter after a successful sign-in. */
  async reset(email: string, clientIp: string): Promise<void> {
    const key = loginAccountKey(email, clientIp);
    await this.prisma.$executeRaw`DELETE FROM "login_attempt_windows" WHERE "accountKey" = ${key}`;
  }
}
