/**
 * Boot-time controls summary (PO-CONFIG-A2).
 *
 * Builds ONE structured dict describing which operational controls are active
 * so the process can log it at startup. Values are booleans, numbers and enum
 * words ONLY: no secret, no URL, no actor name. The dict is built by a pure
 * function (buildProjectOpsControls) so a unit test can drive it with a fake
 * env, and logProjectOpsControls logs it plus one WARN per boolean-style
 * setting among PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN and TIME_TRACKING_ENABLED
 * whose value is set but is not a recognized true/false word.
 *
 * The boolean fields do NOT copy the runtime readers' rules; they CALL them
 * (entitlementsEnabled, entitlementsFailOpen, timeTrackingEnabled). The readers
 * are lenient: any non-empty value that is not a recognized true word
 * ("1", "true", "yes", "on") resolves to FALSE, not to the setting's default,
 * and timeTrackingEnabled does not trim (' true' is false). So the dict reports
 * exactly what the app resolves, and the WARN names the setting (never the
 * value) and the value the app RESOLVED to. The recognition word set used only
 * for the WARN is the union of the readers' true and false words, so a value
 * the reader accepts never triggers a warning.
 */

import { entitlementsEnabled, entitlementsFailOpen } from '../auth/entitlements.client';
import { timeTrackingEnabled } from '../common/workspace/feature-flags';

export type EnvGetter = (key: string) => string | undefined;

const defaultGetter: EnvGetter = (k) => process.env[k];

/** A logging shim so this works with a Nest `Logger`, `console`, or nothing. */
export interface BootControlsLogger {
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

const consoleLogger: BootControlsLogger = {
  log: (m) => console.log(`[boot-controls] ${m}`),
  warn: (m) => console.warn(`[boot-controls] ${m}`),
};

/** Swallows the runtime readers' own warnings inside the pure builder. */
const SILENT_LOGGER = { log: () => {}, warn: () => {}, error: () => {} };

/**
 * The boot controls dict: booleans, numbers and enum words only.
 *
 * - entitlements_enforced: the value the app actually resolves
 *   (entitlementsEnabled: flag on AND a URL set, the reader's own rule).
 * - entitlements_fail_open: the value the app actually resolves
 *   (entitlementsFailOpen; default false).
 * - time_tracking_enabled: the value the app actually resolves
 *   (timeTrackingEnabled; default ON).
 * - federation_actor_count: how many actors the federation allow-list CSV
 *   parsed to (count only, never the actor names); blank/unset is 0.
 * - minio_configured: whether the MinIO credential pair is set (the same rule
 *   MinioService uses, non-production included: configured).
 * - email_encryption_configured: a 64-char hex EMAIL_ENCRYPTION_KEY is present.
 * - production: NODE_ENV is "production" (default when unset, same rule the
 *   MinIO credential rule and env.validation use).
 */
export interface ProjectOpsControls {
  entitlements_enforced: boolean;
  entitlements_fail_open: boolean;
  time_tracking_enabled: boolean;
  federation_actor_count: number;
  minio_configured: boolean;
  email_encryption_configured: boolean;
  production: boolean;
}

/**
 * Recognized boolean words (case-insensitive, surrounding whitespace ignored):
 * the union of the words the runtime readers resolve to true ("1", "true",
 * "yes", "on") or false ("0", "false", "no", "off"). Anything else is
 * unrecognized: the runtime reader resolves it to FALSE (not to a default), so
 * it gets a WARN at boot (see logProjectOpsControls) naming the setting and
 * the value the app resolved to.
 */
const TRUE_WORDS = ['true', '1', 'yes', 'on'];
const FALSE_WORDS = ['false', '0', 'no', 'off'];

export function isRecognizedBoolean(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === '') return true;
  const s = raw.trim().toLowerCase();
  return TRUE_WORDS.includes(s) || FALSE_WORDS.includes(s);
}

export function buildProjectOpsControls(getEnv: EnvGetter = defaultGetter): ProjectOpsControls {
  const production = (getEnv('NODE_ENV') ?? 'production') === 'production';
  const actors = (getEnv('PROJECT_OPS_FEDERATION_ACTORS') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const minioAccessSet = Boolean((getEnv('MINIO_ACCESS_KEY') ?? '').trim());
  const minioSecretSet = Boolean((getEnv('MINIO_SECRET_KEY') ?? '').trim());
  const emailKey = (getEnv('EMAIL_ENCRYPTION_KEY') ?? '').trim();
  return {
    // The REAL runtime readers, so the line can never disagree with the app.
    entitlements_enforced: entitlementsEnabled(getEnv),
    // Silent: this builder stays pure (fake-env testable); the unrecognized-
    // value WARN for FAIL_OPEN is logProjectOpsControls' own job below, and
    // the runtime reader warns once per process on its own (PO-CONFIG-2).
    entitlements_fail_open: entitlementsFailOpen(getEnv, SILENT_LOGGER),
    time_tracking_enabled: timeTrackingEnabled(getEnv),
    federation_actor_count: actors.length,
    // Mirrors resolveMinioCredentials: in production both keys must be set;
    // outside production the client's minioadmin default keeps it configured.
    minio_configured: (minioAccessSet && minioSecretSet) || !production,
    email_encryption_configured: /^[0-9a-f]{64}$/.test(emailKey),
    production,
  };
}

/**
 * Logs the controls dict as ONE INFO line, then one WARN per boolean-style
 * setting among PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN and TIME_TRACKING_ENABLED
 * whose value is set but is not a recognized true/false word. Each warning
 * names the setting (never the value) and the value the app RESOLVED to via
 * its own reader (an unrecognized value resolves to false in both readers).
 */
export function logProjectOpsControls(
  getEnv: EnvGetter = defaultGetter,
  logger: BootControlsLogger = consoleLogger,
): ProjectOpsControls {
  const controls = buildProjectOpsControls(getEnv);
  const flags = [
    { name: 'PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN', resolved: controls.entitlements_fail_open },
    { name: 'TIME_TRACKING_ENABLED', resolved: controls.time_tracking_enabled },
  ];
  for (const { name, resolved } of flags) {
    if (!isRecognizedBoolean(getEnv(name))) {
      logger.warn(
        `project_ops_controls: unrecognized value for ${name}; ` +
          `resolved to ${String(resolved)}`,
      );
    }
  }
  logger.log(`project_ops_controls ${JSON.stringify(controls)}`);
  return controls;
}
