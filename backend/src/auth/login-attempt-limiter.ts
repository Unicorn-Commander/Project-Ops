import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { clientBucket } from '../common/guards/principal-throttler.guard';
import { PrismaService } from '../prisma/prisma.service';

/** Failed sign-ins allowed per (account, client IP) inside one window. */
export const LOGIN_ACCOUNT_MAX_ATTEMPTS = 10;
/** Length of the window, in seconds (15 minutes). */
export const LOGIN_ACCOUNT_WINDOW_SECONDS = 15 * 60;
/** One text for every account, registered or not (no existence oracle). */
export const LOGIN_ACCOUNT_LIMIT_MESSAGE = 'Too many sign-in attempts. Try again later.';
/** Most expired rows one failed sign-in deletes (keeps the write bounded). */
export const LOGIN_ACCOUNT_PRUNE_BATCH = 500;

/**
 * SHA-256 hex of the trimmed, lower-cased email and the client bucket. The
 * counter never stores the address or the IP in the clear.
 *
 * PO-157-P3s: an IPv6 client is bucketed on its /64 (clientBucket, the same
 * helper the per-IP throttler uses), so rotating inside one delegated prefix
 * no longer buys a fresh counter per address. IPv4 is unchanged.
 */
export function loginAccountKey(email: string, clientIp: string): string {
  const normalized = String(email ?? '')
    .trim()
    .toLowerCase();
  const bucket = clientBucket(String(clientIp ?? '').trim()) || 'unknown';
  return createHash('sha256').update(`${normalized}\n${bucket}`).digest('hex');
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
 *
 * PO157-R3-P3-2, by design: once an (email, IP) pair is blocked, the RIGHT
 * password from that IP is refused too until the window passes, because the
 * claim runs before the password. Users behind one shared NAT address share
 * that pair, so failures by one can block another's sign-in for that email
 * from that address for up to 15 minutes. Other IPs are unaffected.
 *
 * PO-157-P3s: the check and the count are ONE statement (claimAttempt). The
 * old pair (a SELECT in assertAllowed, then a separate recordFailure after
 * the bcrypt compare) let N parallel wrong passwords from one (email, IP)
 * all pass the check and all get a password verdict. Now every sign-in
 * claims an attempt up front: the upsert itself counts it, and only a
 * success gives it back (reset), so failures stay counted exactly as before.
 */
@Injectable()
export class LoginAttemptLimiter {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Count this sign-in up front and throw 429 once the (account, IP) bucket
   * has spent its window (one atomic upsert with RETURNING; an old window
   * starts over). PO-157-P3s: check and count are the same statement, so
   * parallel wrong passwords cannot all slip past a separate SELECT.
   *
   * PO157-R3-P3-1: there is one row per (email, IP) pair, so first delete up
   * to LOGIN_ACCOUNT_PRUNE_BATCH rows whose window has passed. An expired row
   * counts for nothing, so this never changes a decision. SKIP LOCKED keeps
   * concurrent claims from waiting on each other's prune.
   *
   * PO157-R4-P2-1: the batch is picked in a MATERIALIZED CTE, which runs
   * exactly once, then joined on the primary key. The old
   * `"accountKey" IN (SELECT ... LIMIT ... FOR UPDATE SKIP LOCKED)` could be
   * planned as a nested-loop semi join that re-ran the locking subquery for
   * every outer row; each re-run skips the rows this statement has already
   * deleted, so one call could delete far more than the batch and take
   * seconds on the pre-auth path. A CTE (not = ANY(ARRAY(...))) because it
   * keeps the lock-and-limit step a separate plan node the join cannot
   * re-scan, and the delete still walks the primary key index.
   */
  async claimAttempt(email: string, clientIp: string): Promise<void> {
    const key = loginAccountKey(email, clientIp);
    await this.prisma.$executeRaw`
      WITH "doomed" AS MATERIALIZED (
        SELECT "accountKey" FROM "login_attempt_windows"
        WHERE "windowStart" <= now() - make_interval(secs => ${LOGIN_ACCOUNT_WINDOW_SECONDS})
        LIMIT ${LOGIN_ACCOUNT_PRUNE_BATCH}
        FOR UPDATE SKIP LOCKED)
      DELETE FROM "login_attempt_windows" w USING "doomed" d
      WHERE w."accountKey" = d."accountKey"`;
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
    if (Number(rows[0]?.attempts ?? 0) > LOGIN_ACCOUNT_MAX_ATTEMPTS) {
      throw new HttpException(LOGIN_ACCOUNT_LIMIT_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Clear this (account, IP) counter after a successful sign-in. */
  async reset(email: string, clientIp: string): Promise<void> {
    const key = loginAccountKey(email, clientIp);
    await this.prisma.$executeRaw`DELETE FROM "login_attempt_windows" WHERE "accountKey" = ${key}`;
  }
}
