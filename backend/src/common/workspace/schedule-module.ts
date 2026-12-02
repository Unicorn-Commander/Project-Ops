import type { DynamicModule } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { cronEnabled } from './feature-flags';

/**
 * F92: the @nestjs/schedule import list, exported from a small module file so
 * the CRON_ENABLED gate can be tested against the EXACT expression AppModule
 * uses (not a re-implementation of the ternary in the spec).
 *
 * It lives in its own file (not app.module.ts) because importing app.module.ts
 * drags in the whole app import graph (version.controller's CJS `require` of
 * package.json, every feature module), which the ESM jest runtime cannot load.
 * This file imports only @nestjs/schedule + feature-flags, so the spec can
 * import it directly.
 *
 * The module is included by default (CRON_ENABLED unset == ON) and omitted when
 * CRON_ENABLED=false, so a multi-replica deployment can run every replica
 * WITHOUT the crons except one. @nestjs/schedule registers a global CronJob
 * factory; when the flag is off the module is omitted from the imports so no
 * crons are registered on that replica.
 */
export function scheduleModuleImports(): DynamicModule[] {
  return cronEnabled() ? [ScheduleModule.forRoot()] : [];
}
