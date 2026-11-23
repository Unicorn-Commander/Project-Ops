import { Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';
import { redactError } from '../common/logging/redact-error';

/**
 * `GET /health` and `GET /health/ready` are @Public(), and @nestjs/terminus
 * copies the thrown error's message verbatim into the 503 body (and logs it).
 * A Prisma connection failure embeds the DATABASE_URL (with its password) and
 * at minimum the database host:port, so the raw error must never reach the
 * attempt boundary: a fixed reason word goes out, the redacted detail goes to
 * the log only.
 */
@Injectable()
export class PrismaHealthIndicator {
  private readonly logger = new Logger(PrismaHealthIndicator.name);

  constructor(
    private prismaService: PrismaService,
    private healthIndicatorService: HealthIndicatorService,
  ) {}

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    return this.healthIndicatorService.check(key).attempt(async () => {
      try {
        await this.prismaService.$queryRaw`SELECT 1`;
      } catch (err) {
        this.logger.error(`database probe failed: ${redactError(err)}`);
        throw new Error(PrismaHealthIndicator.reason(err));
      }
    });
  }

  /** Best-effort classification into a fixed, secret-free reason word. */
  private static reason(e: unknown): 'connect_failed' | 'timeout' {
    const msg = e instanceof Error ? e.message : String(e ?? '');
    return /timeout|timed out|ETIMEDOUT|AbortError|aborted/i.test(msg)
      ? 'timeout'
      : 'connect_failed';
  }
}
