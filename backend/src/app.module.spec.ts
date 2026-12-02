import { ScheduleModule } from '@nestjs/schedule';
import { cronEnabled } from './common/workspace/feature-flags';

/**
 * F92: AppModule gates @nestjs/schedule on CRON_ENABLED (default ON). A
 * multi-replica deployment can run every replica WITHOUT the crons except one
 * by setting CRON_ENABLED=false on all but one.
 *
 * The `cronEnabled` default and the exact expression AppModule uses to build
 * its imports list are asserted here (the full AppModule is not imported, so
 * this suite does not drag in the app's whole module graph and its CJS
 * `require` of package.json).
 */
describe('AppModule CRON_ENABLED gate (F92)', () => {
  const saved = process.env.CRON_ENABLED;

  afterEach(() => {
    if (saved === undefined) delete process.env.CRON_ENABLED;
    else process.env.CRON_ENABLED = saved;
  });

  it('defaults to ON when CRON_ENABLED is unset, so nothing changes for existing deploys', () => {
    delete process.env.CRON_ENABLED;
    expect(cronEnabled()).toBe(true);
  });

  it('reads ON from CRON_ENABLED=true', () => {
    process.env.CRON_ENABLED = 'true';
    expect(cronEnabled()).toBe(true);
  });

  it('reads OFF from CRON_ENABLED=false', () => {
    process.env.CRON_ENABLED = 'false';
    expect(cronEnabled()).toBe(false);
  });

  it('includes the ScheduleModule.forRoot() entry in the import list by default', () => {
    delete process.env.CRON_ENABLED;
    const list = cronEnabled() ? [ScheduleModule.forRoot()] : [];
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(ScheduleModule.forRoot());
  });

  it('omits the ScheduleModule entry from the import list when CRON_ENABLED=false', () => {
    process.env.CRON_ENABLED = 'false';
    const list = cronEnabled() ? [ScheduleModule.forRoot()] : [];
    expect(list).toHaveLength(0);
  });
});
