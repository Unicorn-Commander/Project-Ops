import { Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';

const PROBE_DEADLINE_MS = 2000;
const PROBE_TIMEOUT = Symbol('probe timeout');

/**
 * `GET /health` and `GET /health/ready` are @Public(), and @nestjs/terminus
 * copies the thrown error's message verbatim into the 503 body (and logs it).
 * A Prisma connection failure embeds the DATABASE_URL (with its password) and
 * at minimum the database host:port, so the raw error must never reach the
 * attempt boundary. Only a fixed reason word reaches the body and the log.
 */
@Injectable()
export class PrismaHealthIndicator {
  private readonly logger = new Logger(PrismaHealthIndicator.name);
  private probeInFlight = false;

  constructor(
    private prismaService: PrismaService,
    private healthIndicatorService: HealthIndicatorService,
  ) {}

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    return this.healthIndicatorService.check(key).attempt(async () => {
      if (this.probeInFlight) throw new Error('probe_busy');
      this.probeInFlight = true;
      // Prisma's call includes pool acquisition, the query and release. If it
      // cannot be cancelled, retain single-flight until it actually settles.
      const query = Promise.resolve().then(() => this.prismaService.$queryRaw`SELECT 1`);
      void query.then(
        () => {
          this.probeInFlight = false;
        },
        () => {
          this.probeInFlight = false;
        },
      );
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          query,
          new Promise<never>((_resolve, reject) => {
            deadline = setTimeout(() => reject(PROBE_TIMEOUT), PROBE_DEADLINE_MS);
          }),
        ]);
      } catch (error) {
        const reason = error === PROBE_TIMEOUT ? 'probe_timeout' : 'query_failed';
        this.logger.error(`database probe failed: ${reason}`);
        throw new Error(reason);
      } finally {
        if (deadline) clearTimeout(deadline);
      }
    });
  }
}
