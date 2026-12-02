import { ScheduleModule } from '@nestjs/schedule';
import { cronEnabled } from './common/workspace/feature-flags';
import { scheduleModuleImports } from './common/workspace/schedule-module';

/**
 * F92: AppModule gates @nestjs/schedule on CRON_ENABLED (default ON). A
 * multi-replica deployment can run every replica WITHOUT the crons except one
 * by setting CRON_ENABLED=false on all but one.
 *
 * r2: the spec tests the EXPORTED `scheduleModuleImports` builder (the exact
 * expression AppModule spreads into its imports list) with the flag on and off,
 * rather than re-implementing the ternary. The builder lives in
 * common/workspace/schedule-module.ts (a small module file) so this spec can
 * import it directly without dragging in the whole app.module graph. `cronEnabled`
 * is also asserted so the default (ON when unset) is pinned.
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
    const list = scheduleModuleImports();
    expect(list).toHaveLength(1);
    // The builder returns a ScheduleModule.forRoot() DynamicModule (same
    // shape AppModule spreads into its imports list).
    expect(list[0]).toEqual(ScheduleModule.forRoot());
  });

  it('includes the ScheduleModule.forRoot() entry when CRON_ENABLED=true', () => {
    process.env.CRON_ENABLED = 'true';
    const list = scheduleModuleImports();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(ScheduleModule.forRoot());
  });

  it('omits the ScheduleModule entry from the import list when CRON_ENABLED=false', () => {
    process.env.CRON_ENABLED = 'false';
    const list = scheduleModuleImports();
    expect(list).toHaveLength(0);
  });
});
