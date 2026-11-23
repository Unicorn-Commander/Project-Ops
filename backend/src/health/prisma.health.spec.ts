import { Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { PrismaHealthIndicator } from './prisma.health';

/**
 * PO146-R2-2: GET /health and GET /health/ready are @Public() and run this
 * indicator. @nestjs/terminus copies the thrown error's message into the 503
 * body (and logs it), so the indicator must never let the raw Prisma error
 * (which carries the database host:port and can embed the DSN password) cross
 * the attempt boundary — only a fixed reason word may.
 */

function makeIndicator() {
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]) } as any;
  const indicator = new PrismaHealthIndicator(prisma, new HealthIndicatorService());
  const errSpy = jest
    .spyOn((indicator as any).logger as Logger, 'error')
    .mockImplementation(() => undefined);
  return { indicator, prisma, errSpy };
}

describe('PrismaHealthIndicator: public 503 body never carries the raw error', () => {
  it('connection failure: body has only the fixed reason, no host:port, no message text', async () => {
    const { indicator, prisma, errSpy } = makeIndicator();
    prisma.$queryRaw.mockRejectedValue(
      new Error(
        "Can't reach database server at `127.0.0.1:1` (postgresql://app:REMOVED@db:5432/x)",
      ),
    );

    const result = await indicator.isHealthy('database');
    const body = JSON.stringify(result);

    expect((result as any).database.status).toBe('down');
    expect((result as any).database.message).toBe('connect_failed');
    expect(body).not.toContain('127.0.0.1');
    expect(body).not.toContain('s3cret');
    expect(body).not.toContain('postgresql://');
    expect(body).not.toContain("Can't reach database server");

    // The log keeps the redacted detail (credentials stripped, no password).
    const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('database probe failed');
    expect(logged).not.toContain('s3cret');
  });

  it('classifies a timeout as the fixed word "timeout"', async () => {
    const { indicator, prisma } = makeIndicator();
    prisma.$queryRaw.mockRejectedValue(new Error('connection timeout after 5000ms'));
    const result = await indicator.isHealthy('database');
    expect((result as any).database.message).toBe('timeout');
  });

  it('a successful probe is still reported up', async () => {
    const { indicator } = makeIndicator();
    const result = await indicator.isHealthy('database');
    expect((result as any).database.status).toBe('up');
  });
});
