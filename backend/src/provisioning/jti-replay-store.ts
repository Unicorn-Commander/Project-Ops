import { Injectable } from '@nestjs/common';

/** Upper bound on remembered jti values for one process. */
export const DEFAULT_JTI_CAPACITY = 10_000;

export type JtiClaimResult = 'accepted' | 'replayed' | 'full';

/**
 * Remembers each accepted service-token `jti` until that token's `exp`, so a
 * captured token cannot be sent twice. In memory and per process: a second
 * replica keeps its own set (the 60 second lifetime bounds the exposure).
 *
 * Bounded: when the store is full of still-unexpired jti values it refuses
 * new tokens (fails closed) instead of forgetting old ones.
 */
@Injectable()
export class JtiReplayStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly capacity: number = DEFAULT_JTI_CAPACITY) {}

  /**
   * Record `jti` as used until `exp` (seconds since the epoch). Call only
   * after the token's signature and claims are verified.
   */
  claim(jti: string, exp: number, now: number = Math.floor(Date.now() / 1000)): JtiClaimResult {
    this.evictExpired(now);
    const until = this.seen.get(jti);
    if (until !== undefined) return 'replayed';
    if (this.seen.size >= this.capacity) return 'full';
    this.seen.set(jti, exp);
    return 'accepted';
  }

  get size(): number {
    return this.seen.size;
  }

  private evictExpired(now: number): void {
    for (const [jti, exp] of this.seen) {
      if (exp < now) this.seen.delete(jti);
    }
  }
}
