/**
 * Tests for the boot-time env validator (item 3). Pins the fail-closed
 * behavior for JWT_SECRET + EMAIL_ENCRYPTION_KEY in production, and that
 * dev/test stays permissive so local boot + the suite don't need full secrets.
 */
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { plainToInstance } from 'class-transformer';
import { EnvironmentVariables, validateEnv } from './env.validation';

const HEX64 = 'a'.repeat(64);
const STRONG_JWT = 'x'.repeat(40);

const baseProd = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://project_ops_app:REMOVED@db:5432/project_ops',
  JWT_SECRET: STRONG_JWT,
  EMAIL_ENCRYPTION_KEY: HEX64,
};

describe('validateEnv', () => {
  it('accepts a fully-populated production config', () => {
    expect(() => validateEnv({ ...baseProd })).not.toThrow();
  });

  it('returns the original config untouched on success', () => {
    const cfg = { ...baseProd, EXTRA_UNVALIDATED: 'kept' };
    expect(validateEnv(cfg)).toBe(cfg);
  });

  it('throws when DATABASE_URL is missing (any environment)', () => {
    const { DATABASE_URL, ...rest } = baseProd;
    void DATABASE_URL;
    expect(() => validateEnv(rest)).toThrow(/DATABASE_URL/);
  });

  it('throws in production when JWT_SECRET is unset', () => {
    const { JWT_SECRET, ...rest } = baseProd;
    void JWT_SECRET;
    expect(() => validateEnv(rest)).toThrow(/JWT_SECRET/);
  });

  it('throws in production when JWT_SECRET is too weak', () => {
    expect(() => validateEnv({ ...baseProd, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('throws in production when EMAIL_ENCRYPTION_KEY is unset', () => {
    const { EMAIL_ENCRYPTION_KEY, ...rest } = baseProd;
    void EMAIL_ENCRYPTION_KEY;
    expect(() => validateEnv(rest)).toThrow(/EMAIL_ENCRYPTION_KEY/);
  });

  it('throws in production when EMAIL_ENCRYPTION_KEY is the wrong length', () => {
    expect(() => validateEnv({ ...baseProd, EMAIL_ENCRYPTION_KEY: 'abc123' })).toThrow(
      /EMAIL_ENCRYPTION_KEY/,
    );
  });

  it('does NOT require JWT_SECRET / EMAIL_ENCRYPTION_KEY outside production', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://localhost/project_ops',
      }),
    ).not.toThrow();
  });

  it('rejects a non-numeric PORT', () => {
    expect(() => validateEnv({ ...baseProd, PORT: 'not-a-port' })).toThrow(/PORT/);
  });

  it('rejects a non-boolean KEYCLOAK_ENFORCE_AUDIENCE', () => {
    expect(() => validateEnv({ ...baseProd, KEYCLOAK_ENFORCE_AUDIENCE: 'maybe' })).toThrow(
      /KEYCLOAK_ENFORCE_AUDIENCE/,
    );
  });

  it('accepts string boolean forms for flags', () => {
    expect(() =>
      validateEnv({
        ...baseProd,
        KEYCLOAK_ENFORCE_AUDIENCE: 'false',
        PROJECT_OPS_TENANCY_ENABLED: 'true',
        PROJECT_OPS_USE_ORG_ROUTE: 'false',
      }),
    ).not.toThrow();
  });

  it('accepts the optional org gateway settings', () => {
    expect(() =>
      validateEnv({
        ...baseProd,
        PROJECT_OPS_USE_ORG_ROUTE: true,
        ORG_GATEWAY_BASE_URL: 'https://gateway.fictional.example/v1',
        OPS_CENTER_INTERNAL_URL: 'https://ops-center.fictional.example',
        OPS_CENTER_SERVICE_TOKEN: 'fictional-service-token',
      }),
    ).not.toThrow();
  });

  it('accepts the provisioning and self sign-up flags as booleans and rejects junk', () => {
    expect(() =>
      validateEnv({
        ...baseProd,
        PROVISIONING_ENABLED: 'false',
        SELF_SIGNUP_DISABLED: 'true',
        PROVISIONING_JWT_SECRET: 'fictional-provisioning-secret',
        PROVISIONING_JWT_AUDIENCE: 'project-ops',
      }),
    ).not.toThrow();
    expect(() => validateEnv({ ...baseProd, PROVISIONING_ENABLED: 'sometimes' })).toThrow(
      /PROVISIONING_ENABLED/,
    );
    expect(() => validateEnv({ ...baseProd, SELF_SIGNUP_DISABLED: 'sometimes' })).toThrow(
      /SELF_SIGNUP_DISABLED/,
    );
  });

  it('rejects a non-boolean PROJECT_OPS_USE_ORG_ROUTE', () => {
    expect(() => validateEnv({ ...baseProd, PROJECT_OPS_USE_ORG_ROUTE: 'sometimes' })).toThrow(
      /PROJECT_OPS_USE_ORG_ROUTE/,
    );
  });

  // --- uc-registry (Phase E) — optional vars must not break boot. ---
  it('accepts UC_REGISTRY_URL when present, and tolerates it absent (optional)', () => {
    expect(() => validateEnv({ ...baseProd })).not.toThrow(); // absent
    expect(() =>
      validateEnv({ ...baseProd, UC_REGISTRY_URL: 'http://127.0.0.1:8081' }),
    ).not.toThrow();
  });

  it('rejects a non-numeric UC_REGISTRY_TIMEOUT_MS', () => {
    expect(() => validateEnv({ ...baseProd, UC_REGISTRY_TIMEOUT_MS: 'soon' })).toThrow(
      /UC_REGISTRY_TIMEOUT_MS/,
    );
  });

  // --- Health memory guardrails (P-00085) — optional, positive decimal int. ---
  it('accepts absent health memory thresholds (optional, defaults apply)', () => {
    expect(() => validateEnv({ ...baseProd })).not.toThrow();
  });

  it('accepts positive decimal health memory thresholds', () => {
    expect(() =>
      validateEnv({
        ...baseProd,
        HEALTH_MEMORY_HEAP_MB: '2048',
        HEALTH_MEMORY_RSS_MB: 4096,
      }),
    ).not.toThrow();
  });

  it.each(['abc', '0', '-1', '12.5', '0x10', '1e30'])(
    'rejects invalid HEALTH_MEMORY_HEAP_MB value %p',
    (value) => {
      expect(() => validateEnv({ ...baseProd, HEALTH_MEMORY_HEAP_MB: value })).toThrow(
        /HEALTH_MEMORY_HEAP_MB/,
      );
    },
  );
});

// PO-RLS-4: docker-compose.selfhost.yml keeps PROJECT_OPS_TENANCY_ENABLED off
// by default. Compose interpolates ${VAR:-default} TEXTUALLY, so a quoted
// default (`:-"false"`) hands the container the literal string `"false"`
// (quotes included), which toBool cannot coerce and @IsBoolean then rejects
// at boot. Pin the unquoted form and feed the produced string through the
// real validator.
describe('docker-compose.selfhost.yml PROJECT_OPS_TENANCY_ENABLED default', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const compose = readFileSync(resolve(repoRoot, 'docker-compose.selfhost.yml'), 'utf8');
  const line = compose
    .split('\n')
    .find((l) => l.trimStart().startsWith('PROJECT_OPS_TENANCY_ENABLED:'));

  it('ships an unquoted false default', () => {
    expect(line).toBeDefined();
    expect(line!.trim()).toBe('PROJECT_OPS_TENANCY_ENABLED: ${PROJECT_OPS_TENANCY_ENABLED:-false}');
  });

  it('the string compose produces when unset passes validateEnv and coerces to false', () => {
    const produced = line!.match(/:-([^}]*)\}/)![1];
    expect(produced).toBe('false');
    expect(() =>
      validateEnv({ ...baseProd, PROJECT_OPS_TENANCY_ENABLED: produced }),
    ).not.toThrow();
    const inst = plainToInstance(
      EnvironmentVariables,
      { ...baseProd, PROJECT_OPS_TENANCY_ENABLED: produced },
      { enableImplicitConversion: false },
    );
    expect(inst.PROJECT_OPS_TENANCY_ENABLED).toBe(false);
  });

  it('a quoted "false" would NOT survive validation (why the default stays unquoted)', () => {
    expect(() =>
      validateEnv({ ...baseProd, PROJECT_OPS_TENANCY_ENABLED: '"false"' }),
    ).toThrow(/PROJECT_OPS_TENANCY_ENABLED/);
  });
});
