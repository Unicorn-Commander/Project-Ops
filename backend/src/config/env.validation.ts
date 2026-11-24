/**
 * Startup environment validation (PO security-hardening item 3).
 *
 * Wired into `ConfigModule.forRoot({ validate })` so it runs ONCE at boot,
 * before any provider is constructed. If a required var is missing/weak the
 * process exits with a clear, aggregated error instead of failing later in a
 * confusing way (e.g. a 500 on the first login, or — worse — silently
 * encrypting SMTP passwords under a throwaway key).
 *
 * We use `class-validator` + `class-transformer` here (not Joi/zod) because
 * they are already first-class `dependencies` and the repo's canonical
 * validation mechanism — every DTO is validated by the same libraries via the
 * global ValidationPipe. This keeps one validation idiom across the codebase
 * and adds no new dependency.
 *
 * Production vs non-production: secrets that are merely a footgun in dev are a
 * HARD failure in production (NODE_ENV=production). In dev/test they stay
 * optional so local boot + the test suite don't need a full secret set.
 */
import { plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  MinLength,
  validateSync,
  ValidateIf,
} from 'class-validator';

export enum NodeEnv {
  Development = 'development',
  Production = 'production',
  Test = 'test',
}

const isProd = (env: Record<string, unknown>): boolean =>
  (env.NODE_ENV ?? 'production') === NodeEnv.Production;

/** Coerce common truthy/falsey env strings to a boolean for @IsBoolean. */
const toBool = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const s = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return value; // let @IsBoolean flag anything else
};

/** Coerce a decimal-integer env string to a number; leave anything else for
 * @IsInt to reject. `Number('0x10')` and `Number('1e30')` would otherwise slip
 * through as valid ints and then be misread at runtime by the health
 * controller's own (strict decimal) parser. */
const toIntStrict = ({ value }: { value: unknown }): unknown => {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (!/^\d+$/.test(s)) return value;
  return Number(s);
};

export class EnvironmentVariables {
  // Deliberately exact: the agent pilot only enables for the literal "true".
  @IsOptional()
  @IsIn(['true', 'false'])
  PROJECT_OPS_AGENT_ACTOR_ENABLED: string = 'false';

  @ValidateIf((o: EnvironmentVariables) => o.PROJECT_OPS_AGENT_ACTOR_ENABLED === 'true')
  @IsUUID()
  PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID?: string;

  @ValidateIf((o: EnvironmentVariables) => o.PROJECT_OPS_AGENT_ACTOR_ENABLED === 'true')
  @IsString()
  @IsNotEmpty()
  PROJECT_OPS_AGENT_ACTOR_AGENTS?: string;

  @IsOptional()
  @IsIn(Object.values(NodeEnv))
  NODE_ENV: NodeEnv = NodeEnv.Production;

  @IsOptional()
  @Transform(({ value }) => (value === undefined ? value : Number(value)))
  @IsInt()
  PORT?: number;

  // --- Database (always required: the app cannot run without it) ---
  @IsString()
  @IsNotEmpty()
  DATABASE_URL!: string;

  // --- JWT (local client-portal sessions) ---
  // Required + min length in production; a weak/empty secret silently breaks
  // local-session signing & verification. NOTE: NO @IsOptional() here — it
  // would short-circuit the whole chain when the value is ABSENT, which is
  // exactly the case we must reject. @ValidateIf gates the prod-only behavior:
  // outside production the chain is skipped entirely (so the value stays
  // optional in dev/test).
  @ValidateIf((o: EnvironmentVariables) => o.NODE_ENV === NodeEnv.Production)
  @IsString()
  @IsNotEmpty({
    message: 'JWT_SECRET is required in production (generate: openssl rand -base64 64)',
  })
  @MinLength(32, {
    message: 'JWT_SECRET must be at least 32 characters in production',
  })
  JWT_SECRET?: string;

  // --- Email field-encryption key ---
  // A stored SMTP password is encrypted under this key. A random per-process
  // fallback makes it undecryptable after restart, so in production it MUST be
  // present and a valid 64-char hex (32 bytes) string. (No @IsOptional — see
  // JWT_SECRET above.)
  @ValidateIf((o: EnvironmentVariables) => o.NODE_ENV === NodeEnv.Production)
  @IsString()
  @IsNotEmpty({
    message: 'EMAIL_ENCRYPTION_KEY is required in production (generate: openssl rand -hex 32)',
  })
  @MinLength(64, {
    message: 'EMAIL_ENCRYPTION_KEY must be a 64-char hex string (openssl rand -hex 32)',
  })
  EMAIL_ENCRYPTION_KEY?: string;

  // --- Keycloak audience binding (item 1) — optional, but type-checked. ---
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  KEYCLOAK_ENFORCE_AUDIENCE?: boolean;

  // --- Keycloak realm token lifetime fence (optional, defaults to 24 hours). ---
  @IsOptional()
  @Transform(toIntStrict)
  @IsInt()
  @Min(0)
  KEYCLOAK_MAX_TOKEN_LIFETIME_SECONDS?: number;

  // Optional comma-separated CIDRs for the immediate reverse-proxy peer. When
  // unset, private/Docker and loopback ranges are trusted; forwarded headers
  // from any other peer are ignored by the principal throttler.
  @IsOptional()
  @IsString()
  TRUSTED_PROXY_CIDRS?: string;

  // Honour CF-Connecting-IP from a trusted proxy peer. Default false: Traefik
  // passes a client-sent copy through, so only set this when Cloudflare is
  // the sole ingress and overwrites the header (PO157-R3-P2-1).
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  TRUST_CF_CONNECTING_IP?: boolean;

  // Public API origin used in MCP OAuth protected-resource metadata. When
  // unset, metadata falls back to the request's forwarded proto/host.
  @IsOptional()
  @IsString()
  PUBLIC_API_BASE_URL?: string;

  // Additional browser origins allowed to call the MCP bearer endpoint.
  // CORS_ORIGIN and FRONTEND_URL remain allowed automatically.
  @IsOptional()
  @IsString()
  MCP_CORS_ORIGINS?: string;

  // --- Tenancy master switch (item 2) — optional, type-checked. ---
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  PROJECT_OPS_TENANCY_ENABLED?: boolean;

  // --- Triage org gateway route (default OFF; old LAN inference stays active
  // until the deployment explicitly supplies the gateway settings). ---
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  PROJECT_OPS_USE_ORG_ROUTE?: boolean;

  @IsOptional()
  @IsString()
  ORG_GATEWAY_BASE_URL?: string;

  @IsOptional()
  @IsString()
  OPS_CENTER_INTERNAL_URL?: string;

  @IsOptional()
  @IsString()
  OPS_CENTER_SERVICE_TOKEN?: string;

  // --- Ops-Center workspace provisioning (P2). Default OFF: the routes 404. ---
  // Does not change the Keycloak audience list. The service JWT is verified
  // with PROVISIONING_JWT_SECRET (HS256) and/or PROVISIONING_JWT_PUBLIC_KEY
  // (RS256). Audience defaults to project-ops when unset.
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  PROVISIONING_ENABLED?: boolean;

  @IsOptional()
  @IsString()
  PROVISIONING_JWT_SECRET?: string;

  @IsOptional()
  @IsString()
  PROVISIONING_JWT_PUBLIC_KEY?: string;

  @IsOptional()
  @IsString()
  PROVISIONING_JWT_AUDIENCE?: string;

  @IsOptional()
  @IsString()
  PROVISIONING_JWT_ISSUER?: string;

  // Customer-ring self sign-up kill switch. Default OFF: no behaviour change.
  // When true, POST /auth/register and POST /auth/client-signup/:token return 404.
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  SELF_SIGNUP_DISABLED?: boolean;

  // --- uc-registry (Phase E) — OPTIONAL. When unset the registry client is a
  // pure no-op (workspace creation behaves exactly as today). When set, PO
  // registers each workspace it creates with uc-registry (the suite SoR). Just
  // type-checked here as an optional string; reachability is verified at deploy
  // time per docs/PHASE-E-PROD-RUNBOOK.md. ---
  @IsOptional()
  @IsString()
  UC_REGISTRY_URL?: string;

  // --- Customer-Ops read-through (Quotes & Proposals seam, QUOTES-CONTRACT-v1
  // §3) — OPTIONAL. Unset ⇒ the Quote panel renders its cached summary with a
  // "connect Customer-Ops" note and nothing else changes. Type-checked only;
  // the token VALUE lives in the env / Vaultwarden, never in a repo. ---
  @IsOptional()
  @IsString()
  CUSTOMER_OPS_BASE_URL?: string;

  @IsOptional()
  @IsString()
  CUSTOMER_OPS_SERVICE_TOKEN?: string;

  @IsOptional()
  @Transform(({ value }) => (value === undefined ? value : Number(value)))
  @IsInt()
  CUSTOMER_OPS_TIMEOUT_MS?: number;

  // Extra origins a `pdf.url` on the quote-accepted seam may be fetched from,
  // beyond CUSTOMER_OPS_BASE_URL (CSV of absolute URLs). With neither set, a
  // `pdf.url` is REFUSED and only `pdf.base64` federates — fail closed.
  @IsOptional()
  @IsString()
  QUOTES_PDF_ALLOWED_ORIGINS?: string;

  // Optional per-request timeout (ms) for uc-registry calls; defaults to 5000.
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? value : Number(value)))
  @IsInt()
  UC_REGISTRY_TIMEOUT_MS?: number;

  // --- Health memory guardrails (MB) — OPTIONAL. Raise without a rebuild when
  // the running backend's working set exceeds the defaults; see
  // HealthController. Only a positive decimal integer is accepted (the same
  // shape the controller parses), so a typo is caught at boot rather than
  // silently ignored or misread. ---
  @IsOptional()
  @Transform(toIntStrict)
  @IsInt()
  @Min(1)
  HEALTH_MEMORY_HEAP_MB?: number;

  @IsOptional()
  @Transform(toIntStrict)
  @IsInt()
  @Min(1)
  HEALTH_MEMORY_RSS_MB?: number;
}

/**
 * The `validate` hook ConfigModule.forRoot expects. Throws (aborting boot) when
 * any constraint fails, aggregating every error into one message so a
 * misconfigured deploy gets the full list at once.
 *
 * Returns the original config untouched on success — we do NOT replace
 * `process.env` semantics; downstream code keeps reading via ConfigService as
 * before. `forbidNonWhitelisted` is OFF deliberately: the app has many more env
 * vars (MinIO, Redis, SMTP, Brigade, inference URLs, …) than we validate here,
 * and rejecting unknown keys would break them.
 */
export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: false,
  });

  const errors = validateSync(validated, {
    skipMissingProperties: false,
    forbidNonWhitelisted: false,
    whitelist: false,
  });

  if (errors.length > 0) {
    const details = errors
      .map((e) => Object.values(e.constraints ?? { unknown: `${e.property} is invalid` }))
      .flat()
      .join('; ');
    const mode = isProd(config) ? 'production' : 'non-production';
    throw new Error(
      `Invalid environment configuration (${mode}): ${details}. ` +
        `See backend/.env.example for the required values.`,
    );
  }

  return config;
}
