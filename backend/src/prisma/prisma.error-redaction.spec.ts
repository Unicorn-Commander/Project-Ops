import { PrismaService } from './prisma.service';

/**
 * PO146-R2-3: ensureTimeTrackingConstraints logged `(error as Error).message`
 * unredacted; a connection failure there can quote the DATABASE_URL. The
 * private method is exercised through the prototype so no PrismaClient (and no
 * database) is constructed.
 */
describe('PrismaService.ensureTimeTrackingConstraints: log is redacted (PO146-R2-3)', () => {
  it('warns with the redacted error, never the raw DSN password', async () => {
    const service = Object.create(PrismaService.prototype) as any;
    const warn = jest.fn();
    service.logger = { warn, log: jest.fn() };
    service.$executeRawUnsafe = jest
      .fn()
      .mockRejectedValue(
        new Error('connect failed postgresql://app:REMOVED@db:5432/x password=s3cret'),
      );

    const ensure = (PrismaService.prototype as any)['ensureTimeTrackingConstraints'] as (
      this: unknown,
    ) => Promise<void>;
    await ensure.call(service);

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('Could not ensure time-tracking constraints');
    expect(logged).not.toContain('s3cret');
  });
});
