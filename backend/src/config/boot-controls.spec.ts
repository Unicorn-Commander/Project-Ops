/**
 * Tests for the boot controls summary (PO-CONFIG-A2): the dict carries only
 * booleans/numbers/enum words (no "://" anywhere), and an unrecognized
 * boolean-style value produces a WARN (naming the setting, never the value)
 * and resolves to that setting's default.
 */
import {
  buildProjectOpsControls,
  logProjectOpsControls,
  type BootControlsLogger,
  type EnvGetter,
} from './boot-controls';

const env =
  (vars: Record<string, string>): EnvGetter =>
  (key) =>
    vars[key];

const fakeLogger = (): { logger: BootControlsLogger; logs: string[]; warns: string[] } => {
  const logs: string[] = [];
  const warns: string[] = [];
  return {
    logger: { log: (m) => logs.push(m), warn: (m) => warns.push(m) },
    logs,
    warns,
  };
};

const FULL_PROD = {
  NODE_ENV: 'production',
  PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true',
  UC_ENTITLEMENTS_URL: 'https://entitlements.fictional.example/v1',
  PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'false',
  TIME_TRACKING_ENABLED: 'true',
  PROJECT_OPS_FEDERATION_ACTORS: 'customer-ops, accounting-ops',
  MINIO_ACCESS_KEY: 'minio-access',
  MINIO_SECRET_KEY: 'minio-secret',
  EMAIL_ENCRYPTION_KEY: 'a'.repeat(64),
};

describe('buildProjectOpsControls', () => {
  it('holds only booleans, numbers and enum words: no "://" in the dict', () => {
    const controls = buildProjectOpsControls(env(FULL_PROD));
    const serialized = JSON.stringify(controls);
    expect(serialized).not.toContain('://');
    for (const [key, value] of Object.entries(controls)) {
      const type = typeof value;
      expect(['boolean', 'number']).toContain(type);
      if (type === 'number') {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
      void key;
    }
  });

  it('reports a fully-armed production deployment', () => {
    expect(buildProjectOpsControls(env(FULL_PROD))).toEqual({
      entitlements_enforced: true,
      entitlements_fail_open: false,
      time_tracking_enabled: true,
      federation_actor_count: 2,
      minio_configured: true,
      email_encryption_configured: true,
      production: true,
    });
  });

  it('reports the defaults for an empty env', () => {
    // Unset NODE_ENV means production (the rule env.validation and the MinIO
    // credential rule both use), so no MinIO keys means minio_configured false.
    expect(buildProjectOpsControls(env({}))).toEqual({
      entitlements_enforced: false,
      entitlements_fail_open: false,
      time_tracking_enabled: true,
      federation_actor_count: 0,
      minio_configured: false,
      email_encryption_configured: false,
      production: true,
    });
  });

  it('reports an explicitly non-production deployment', () => {
    expect(buildProjectOpsControls(env({ NODE_ENV: 'development' }))).toEqual({
      entitlements_enforced: false,
      entitlements_fail_open: false,
      time_tracking_enabled: true,
      federation_actor_count: 0,
      minio_configured: true,
      email_encryption_configured: false,
      production: false,
    });
  });

  it('counts federation actors only: blank CSV entries do not count', () => {
    const controls = buildProjectOpsControls(
      env({ ...FULL_PROD, PROJECT_OPS_FEDERATION_ACTORS: ' customer-ops , , accounting-ops ' }),
    );
    expect(controls.federation_actor_count).toBe(2);
  });

  it('leaves the gate unarmed when the flag is on but the URL is unset', () => {
    const { UC_ENTITLEMENTS_URL, ...rest } = FULL_PROD;
    void UC_ENTITLEMENTS_URL;
    expect(buildProjectOpsControls(env(rest)).entitlements_enforced).toBe(false);
  });

  it('requires both MinIO keys in production; either is enough in dev', () => {
    const { MINIO_ACCESS_KEY, ...rest } = FULL_PROD;
    void MINIO_ACCESS_KEY;
    expect(buildProjectOpsControls(env(rest)).minio_configured).toBe(false);
    expect(
      buildProjectOpsControls(env({ ...rest, NODE_ENV: 'development' })).minio_configured,
    ).toBe(true);
  });

  it('only counts a 64-char hex key as email encryption configured', () => {
    expect(
      buildProjectOpsControls(env({ ...FULL_PROD, EMAIL_ENCRYPTION_KEY: 'xyz' }))
        .email_encryption_configured,
    ).toBe(false);
    expect(
      buildProjectOpsControls(env({ ...FULL_PROD, EMAIL_ENCRYPTION_KEY: 'Z'.repeat(64) }))
        .email_encryption_configured,
    ).toBe(false);
  });
});

describe('logProjectOpsControls', () => {
  it('logs ONE project_ops_controls info line and no warnings for recognized values', () => {
    const { logger, logs, warns } = fakeLogger();
    logProjectOpsControls(env(FULL_PROD), logger);
    expect(warns).toEqual([]);
    const line = logs.find((m) => m.startsWith('project_ops_controls'));
    expect(line).toBeDefined();
    const parsed = JSON.parse((line as string).slice('project_ops_controls '.length));
    expect(parsed).toEqual({
      entitlements_enforced: true,
      entitlements_fail_open: false,
      time_tracking_enabled: true,
      federation_actor_count: 2,
      minio_configured: true,
      email_encryption_configured: true,
      production: true,
    });
  });

  it('unrecognized FAIL_OPEN: WARNs the setting name (not the value) and resolves false', () => {
    const { logger, logs, warns } = fakeLogger();
    logProjectOpsControls(env({ ...FULL_PROD, PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'plz' }), logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN');
    expect(warns[0]).toContain('default false');
    expect(warns[0]).not.toContain('plz');
    const line = logs.find((m) => m.startsWith('project_ops_controls'));
    expect(line).toBeDefined();
    const parsed = JSON.parse((line as string).slice('project_ops_controls '.length));
    expect(parsed.entitlements_fail_open).toBe(false);
  });

  it('unrecognized TIME_TRACKING_ENABLED: WARNs the setting name and resolves true', () => {
    const { logger, warns } = fakeLogger();
    logProjectOpsControls(env({ ...FULL_PROD, TIME_TRACKING_ENABLED: 'maybe' }), logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('TIME_TRACKING_ENABLED');
    expect(warns[0]).toContain('default true');
    expect(warns[0]).not.toContain('maybe');
  });

  it('warns once per unrecognized setting when both are junk', () => {
    const { logger, warns } = fakeLogger();
    logProjectOpsControls(
      env({
        ...FULL_PROD,
        PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: 'a',
        TIME_TRACKING_ENABLED: 'b',
      }),
      logger,
    );
    expect(warns).toHaveLength(2);
    expect(warns.some((m) => m.includes('PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN'))).toBe(true);
    expect(warns.some((m) => m.includes('TIME_TRACKING_ENABLED'))).toBe(true);
  });

  it('stays quiet when the settings are unset (the default applies silently)', () => {
    const { logger, warns } = fakeLogger();
    const { PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN, TIME_TRACKING_ENABLED, ...rest } = FULL_PROD;
    void PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN;
    void TIME_TRACKING_ENABLED;
    logProjectOpsControls(env(rest), logger);
    expect(warns).toEqual([]);
  });
});
