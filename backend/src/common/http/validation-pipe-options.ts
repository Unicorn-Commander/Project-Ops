import { type ValidationPipeOptions } from '@nestjs/common';

/**
 * The exact options the global ValidationPipe is built with in main.ts.
 * Exported from one place so tests can run bodies through a pipe that is
 * byte-for-byte the production one (PO-VALPIPE-1): a test app or unit test
 * that hand-copies these options can silently drift from main.ts, which is
 * exactly how the ISO-2 harness ended up running a DIFFERENT pipe (no
 * transform, no implicit conversion) than production does.
 */
export const globalValidationPipeOptions: ValidationPipeOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: {
    enableImplicitConversion: true,
  },
};
