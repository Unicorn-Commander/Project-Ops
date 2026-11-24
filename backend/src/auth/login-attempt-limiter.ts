import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

/** Sign-in attempts allowed per account inside one window. */
export const LOGIN_ACCOUNT_MAX_ATTEMPTS = 10;
/** Length of the per-account window, in seconds (15 minutes). */
export const LOGIN_ACCOUNT_WINDOW_SECONDS = 15 * 60;
/** One text for every account, registered or not (no existence oracle). */
export const LOGIN_ACCOUNT_LIMIT_MESSAGE = 'Too many sign-in attempts. Try again later.';

/** SHA-256 hex of the trimmed, lower-cased email; the counter never stores the address. */
export function loginAccountKey(email: string): string {
  return createHash('sha256')
    .update(
      String(email ?? '')
        .trim()
        .toLowerCase(),
    )
    .digest('hex');
}

/**
 * PO-BF-3: per-account ceiling on POST /auth/login, next to the per-IP
 * throttler. The count lives in PostgreSQL, so it is shared by every replica
 * and survives a restart, and rotating IPs does not reset it.
 *
 * Every attempt is counted (one atomic upsert) BEFORE the user lookup, so an
 * unknown email and a registered one take the same path and get the same
 * refusal. A successful sign-in clears the account's counter.
 */
@Injectable()
export class LoginAttemptLimiter {
  constructor(private readonly prisma: PrismaService) {}

  /** Count one attempt; throws 429 once the account is over its ceiling. */
  async consume(email: string): Promise<void> {
    const key = loginAccountKey(email);
    const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
      INSERT INTO "login_attempt_windows" ("accountKey", "windowStart", "attempts")
      VALUES (${key}, now(), 1)
      ON CONFLICT ("accountKey") DO UPDATE SET
        "attempts" = CASE
          WHEN "login_attempt_windows"."windowStart" <= now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})
          THEN 1 ELSE "login_attempt_windows"."attempts" + 1 END,
        "windowStart" = CASE
          WHEN "login_attempt_windows"."windowStart" <= now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})
          THEN now() ELSE "login_attempt_windows"."windowStart" END
      RETURNING "attempts"`;
    const attempts = Number(rows[0]?.attempts ?? 0);
    if (attempts > LOGIN_ACCOUNT_MAX_ATTEMPTS) {
      throw new HttpException(LOGIN_ACCOUNT_LIMIT_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Clear the account's counter after a successful sign-in. */
  async reset(email: string): Promise<void> {
    const key = loginAccountKey(email);
    await this.prisma.$executeRaw`DELETE FROM "login_attempt_windows" WHERE "accountKey" = ${key}`;
  }
}
