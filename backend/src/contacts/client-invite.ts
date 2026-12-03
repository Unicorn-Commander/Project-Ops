import { GoneException } from '@nestjs/common';
import { createHash } from 'node:crypto';

/** Default lifetime when CLIENT_INVITE_TTL_DAYS is unset or not a positive number. */
export const CLIENT_INVITE_TTL_DAYS_DEFAULT = 14;

/**
 * PO-KEY-1: sha256-hex of a client-portal invitation token. The token column
 * on Contact stores the HASH, not the raw token; the raw token only ever lives
 * in the emailed link and (during the transition) in pre-deploy legacy rows.
 * The `invite:<hash>` membership row stores the hash too (see inviteToPortal).
 */
export function sha256Hex(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * PO-KEY-1: the legacy raw shape of a client-portal invite token, as minted by
 * inviteToPortal: `randomBytes(16).toString('hex')` (contacts.service.ts) —
 * exactly 32 lowercase hex chars. A stored sha256 is 64 hex chars and must
 * never match here: the raw-token fallback in clientSignup is gated on this
 * shape so that reading a stored hash from the database and presenting it as a
 * token is refused (the hash lookup misses because sha256(hash) is not stored).
 */
export const LEGACY_RAW_TOKEN_RE = /^[0-9a-f]{32}$/;

export const CLIENT_INVITE_EXPIRED_MESSAGE =
  'This invitation has expired. Ask the person who invited you to send a new one.';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Days a client-portal invite stays usable, from CLIENT_INVITE_TTL_DAYS.
 * Unset, blank, non-numeric, or < 1 all fall back to 14. Fractional values
 * are floored (0.5 → default, 14.9 → 14).
 */
export function clientInviteTtlDays(raw?: string): number {
  const value = raw === undefined ? process.env.CLIENT_INVITE_TTL_DAYS : raw;
  if (value == null || String(value).trim() === '') {
    return CLIENT_INVITE_TTL_DAYS_DEFAULT;
  }
  const parsed = Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < 1) {
    return CLIENT_INVITE_TTL_DAYS_DEFAULT;
  }
  return Math.floor(parsed);
}

/** Absolute expiry: invitationSentAt plus the TTL. 14 days means 14 × 24 hours. */
export function clientInviteExpiresAt(invitationSentAt: Date, ttlDays: number): Date {
  return new Date(invitationSentAt.getTime() + ttlDays * MS_PER_DAY);
}

/**
 * True when the invite can no longer be used.
 * A missing or invalid invitationSentAt counts as expired: the only writer
 * (inviteToPortal) always stores the issue time, so an undated token has
 * no lifetime to derive and must be re-issued.
 */
export function isClientInviteExpired(
  invitationSentAt: Date | null | undefined,
  now: Date = new Date(),
  ttlDays: number = clientInviteTtlDays(),
): boolean {
  if (invitationSentAt == null || Number.isNaN(invitationSentAt.getTime())) {
    return true;
  }
  return now.getTime() >= clientInviteExpiresAt(invitationSentAt, ttlDays).getTime();
}

/** Signup rejects an expired invite with 410 and does not create a user. */
export function assertClientInviteCurrent(
  invitationSentAt: Date | null | undefined,
  now: Date = new Date(),
  ttlDays: number = clientInviteTtlDays(),
): void {
  if (isClientInviteExpired(invitationSentAt, now, ttlDays)) {
    throw new GoneException(CLIENT_INVITE_EXPIRED_MESSAGE);
  }
}

/**
 * Link embedded in the invitation email: /auth/client-signup#token=<token>.
 * The token rides in the URL FRAGMENT, which a browser never sends to a
 * server, so it stays out of proxy access logs and Referer headers
 * (PO157-R2-B3-1). Links already sent in the old /auth/client-signup/<token>
 * and /auth/contact-signup/<token> forms keep working in the frontend.
 */
export function buildClientInviteUrl(frontendUrl: string, invitationToken: string): string {
  return `${frontendUrl}/auth/client-signup#token=${encodeURIComponent(invitationToken)}`;
}
