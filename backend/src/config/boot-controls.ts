/**
 * Boot-time controls summary (PO-CONFIG-A2).
 *
 * Builds ONE structured dict describing which operational controls are active
 * so the process can log it at startup. Values are booleans, numbers and enum
 * words ONLY: no secret, no URL, no actor name. The dict is built by a pure
 * function (buildProjectOpsControls) so a unit test can drive it with a fake
 * env, and logProjectOpsControls logs it plus one WARN per boolean-style
 * setting whose value is set but is not a recognized true/false word (the
 * setting name is named, never the value, and the warning says which default
 * was applied).
 *
 * The recognition rules mirror the runtime readers, NOT the boot validator:
 * entitlementsFailOpen (auth/entitlements.client.ts) and timeTrackingEnabled
 * (common/workspace/feature-flags.ts) both read with a lenient truthy() that
 * falls back to their default for ANY unrecognized word, so a typo like
 * "plz" silently resolves to the default. This module reports that. It must not
 * be tightened to the env.validation.ts toBool word set: that validator only
 * knows the vars it declares, so a "maybe" FAIL_OPEN passes boot validation and
 * reaches the lenient reader; flagging it here as unrecognized would contradict
 * the dict (which resolves it to false via the same lenient rule) and, if ever
 * made to abort boot, would be a behaviour change this item forbids.
 */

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

/**
 * The boot controls dict: booleans, numbers and enum words only.
 *
 * - entitlements_enforced: the Ops-Center entitlements gate is ARMED (flag on
 *   AND a URL set), same rule as entitlementsEnabled.
 * - entitlements_fail_open: on an indeterminate entitlements result, degrade to
 *   the allowlist (true) instead of denying (false, default); unrecognized
 *   words resolve to the default (see parseRecognizedBoolean below).
 * - time_tracking_enabled: master switch, default ON; unrecognized words
 *   resolve to the default.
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
 * the same set the lenient runtime readers treat as true ("1", "true", "yes",
 * "on") or false ("0", "false", "no", "off"). Anything else is unrecognized:
 * it resolves to the setting's default (matching the runtime readers) and gets
 * a WARN at boot (see logProjectOpsControls).
 */
export function parseRecognizedBoolean(
  raw: string | undefined,
  fallback: boolean,
): { value: boolean; recognized: boolean } {
  if (raw == null || raw.trim() === '') return { value: fallback, recognized: true };
  const s = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return { value: true, recognized: true };
  if (['false', '0', 'no', 'off'].includes(s)) return { value: false, recognized: true };
  return { value: fallback, recognized: false };
}

export function buildProjectOpsControls(getEnv: EnvGetter = defaultGetter): ProjectOpsControls {
  const production = (getEnv('NODE_ENV') ?? 'production') === 'production';
  const entitlementsUrl = (getEnv('UC_ENTITLEMENTS_URL') ?? '').trim();
  const flagOn = (raw: string | undefined) => {
    const s = (raw ?? '').trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  };
  const failOpen = parseRecognizedBoolean(getEnv('PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN'), false);
  const timeTracking = parseRecognizedBoolean(getEnv('TIME_TRACKING_ENABLED'), true);
  const actors = (getEnv('PROJECT_OPS_FEDERATION_ACTORS') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const minioAccessSet = Boolean((getEnv('MINIO_ACCESS_KEY') ?? '').trim());
  const minioSecretSet = Boolean((getEnv('MINIO_SECRET_KEY') ?? '').trim());
  const emailKey = (getEnv('EMAIL_ENCRYPTION_KEY') ?? '').trim();
  return {
    entitlements_enforced:
      flagOn(getEnv('PROJECT_OPS_ENTITLEMENTS_ENABLED')) && entitlementsUrl !== '',
    entitlements_fail_open: failOpen.value,
    time_tracking_enabled: timeTracking.value,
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
 * whose value is set but is not a recognized true/false word. Each warning names
 * the setting (never the value) and the default that was applied.
 */
export function logProjectOpsControls(
  getEnv: EnvGetter = defaultGetter,
  logger: BootControlsLogger = consoleLogger,
): ProjectOpsControls {
  const controls = buildProjectOpsControls(getEnv);
  const flags = [
    {
      name: 'PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN',
      raw: getEnv('PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN'),
      fallback: false,
    },
    { name: 'TIME_TRACKING_ENABLED', raw: getEnv('TIME_TRACKING_ENABLED'), fallback: true },
  ];
  for (const { name, raw, fallback } of flags) {
    const { recognized } = parseRecognizedBoolean(raw, fallback);
    if (!recognized) {
      logger.warn(
        `project_ops_controls: unrecognized value for ${name}; ` +
          `default ${String(fallback)} applied`,
      );
    }
  }
  logger.log(`project_ops_controls ${JSON.stringify(controls)}`);
  return controls;
}
