import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import jsonwebtoken from 'jsonwebtoken';
import type { Algorithm, VerifyOptions } from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { AuthService, JwtPayload } from '../auth.service';
import { User } from '@prisma/client';
import { AgentActorService } from '../agent-actor.service';
import { hasAgentActorClaim } from '../agent-actor.policy';
import { isMcpRequest } from '../oauth-discovery/mcp-auth-header';
import {
  FEDERATION_ACTORS_ENV,
  isHumanSessionPayload,
  parseFederationActors,
  readActorClientId,
} from '../../common/workspace/federation-token';

/**
 * F92-15: hard cap on the OIDC discovery fetch so a hung IdP cannot hang the
 * key lookup for every signed request.
 */
const OIDC_DISCOVERY_TIMEOUT_MS = 5000;

/**
 * Multi-token JWT strategy.
 *
 * Accepts:
 * 1. Locally-signed HS256 JWTs (existing browser flow — issued by
 *    AuthService after the user logs in via Keycloak OIDC callback).
 * 2. Keycloak realm-signed RS256 JWTs (cross-app federation flow — used
 *    by other ecosystem services that forward the user's realm token).
 * 3. Brigade federation broker RS256 JWTs (Brigade-brokered MCP calls
 *    from customer-facing clients via brigade.unicorncommander.ai).
 *
 * The signing key resolves by `iss` + `alg` inspection at request time:
 *   HS256                            -> ConfigService.get('JWT_SECRET')
 *   RS256 + iss in BRIGADE_TRUSTED   -> Brigade JWKS (per-issuer client)
 *   RS256 (other)                    -> Keycloak realm JWKS
 *
 * AuthService.validateJwtPayload then disambiguates payload shapes by
 * the `iss` claim and JIT-provisions a project-ops User row when needed
 * (gated by access-list, same rules as the /auth/keycloak browser
 * callback).
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly logger = new Logger(JwtStrategy.name);
  private readonly realmIssuers: Set<string>;
  private readonly brigadeJwksByIss: Map<string, JwksClient>;
  private readonly localSecret: string;
  private readonly brigadeTrustedIssuers: Set<string>;
  private readonly brigadeExpectedAudience: string;
  private readonly keycloakEnforceAudience: boolean;
  private readonly keycloakExpectedAudiences: Set<string>;
  private readonly oidcIssuerAudiences: Map<string, Set<string>>;
  private readonly keycloakMaxTokenLifetimeSeconds: number;
  private readonly federationActors: Set<string>;

  constructor(
    configService: ConfigService,
    private authService: AuthService,
    @Optional() private readonly agentActors?: AgentActorService,
  ) {
    const localSecret = configService.get<string>('JWT_SECRET') || '';
    const webSessionSecret = configService.get<string>('PO_SESSION_JWT_SECRET') || '';
    const realmJwksUri = JwtStrategy.buildJwksUri(configService);
    const realmIssuer = JwtStrategy.buildRealmIssuer(configService);
    const configuredIssuers =
      configService.get<string>('OIDC_TRUSTED_ISSUERS')?.trim() || undefined;
    const realmIssuers = new Set(
      configuredIssuers === undefined
        ? realmIssuer
          ? [realmIssuer]
          : []
        : configuredIssuers
            .split(',')
            .map((issuer) => issuer.trim())
            .filter(Boolean),
    );
    const discoveredClients = new Map<string, Promise<JwksClient>>();
    const brigadeJwksByIss = JwtStrategy.buildBrigadeJwksClients(configService);
    // Audience-binding inputs (ported from the retired BrigadeJwtVerifier):
    // PO only accepts a federation token minted FOR project-ops. A token whose
    // `aud` is some other app (accounting-ops, meeting-ops, …) is rejected even
    // if its signature + issuer verify — see validate().
    const brigadeExpectedAudience =
      configService.get<string>('BRIGADE_EXPECTED_AUDIENCE') || 'project-ops';
    // Keycloak realm-token audience binding. The uchub realm is SHARED across
    // every UC app, so a realm RS256 token minted for a sibling client
    // (accounting-ops, meeting-ops, …) verifies against the same JWKS. Without
    // an `aud`/`azp` check, PO would accept it — a cross-app confused-deputy.
    // Default the allow-list to the PO Keycloak client id so dogfood keeps
    // working; tune via KEYCLOAK_EXPECTED_AUDIENCES (CSV) before flipping
    // enforcement off. See validate() for the claim semantics.
    const keycloakEnforceAudience = JwtStrategy.readBoolEnv(
      configService.get<string>('KEYCLOAK_ENFORCE_AUDIENCE'),
      true,
    );
    const keycloakExpectedAudiences = JwtStrategy.buildKeycloakExpectedAudiences(configService);
    const oidcIssuerAudiences = JwtStrategy.buildOidcIssuerAudiences(configService, realmIssuers);
    const keycloakMaxTokenLifetimeSeconds = JwtStrategy.readMaxTokenLifetime(
      configService.get<string>('KEYCLOAK_MAX_TOKEN_LIFETIME_SECONDS'),
    );
    const federationActors = parseFederationActors(
      configService.get<string>(FEDERATION_ACTORS_ENV),
    );

    let jwks: JwksClient | undefined;
    if (realmJwksUri) {
      jwks = jwksClient({
        jwksUri: realmJwksUri,
        cache: true,
        cacheMaxAge: 10 * 60 * 1000, // 10 minutes
        rateLimit: true,
        jwksRequestsPerMinute: 12,
      });
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      // The verified request is needed to forward the same raw bearer to the
      // Ops-Center entitlement gate. Passport still verifies the token before
      // invoking validate; this option only exposes the request alongside the
      // verified payload.
      passReqToCallback: true,
      ignoreExpiration: false,
      // The hybrid strategy supports the legacy local HS256 path and the
      // external RS256 paths. Each branch below performs a second,
      // branch-specific verification with a pinned algorithm before Passport
      // receives the key; the local secret is never used for a realm token.
      algorithms: ['HS256', 'RS256'],
      // secretOrKeyProvider runs per-request; we inspect the JWT header
      // + payload and resolve the right key on the fly. Provider must
      // call done(err, key).
      secretOrKeyProvider: (
        request: any,
        rawJwtToken: any,
        done: (err: any, secretOrKey?: string | Buffer) => void,
      ) => {
        try {
          const token =
            typeof rawJwtToken === 'string' ? rawJwtToken : (rawJwtToken?.toString?.() ?? '');
          const decoded: any = jsonwebtoken.decode(token, { complete: true });
          const alg = decoded?.header?.alg;
          const kid = decoded?.header?.kid;
          const iss: string | undefined = decoded?.payload?.iss;

          // A token claiming to be from Keycloak must be asymmetric. This is
          // the algorithm-confusion fence between the local HS256 secret and
          // the realm's RS256 JWKS.
          if (iss && realmIssuers.has(iss) && alg !== 'RS256') {
            done(new Error('Keycloak tokens must use RS256'));
            return;
          }

          // Agent actors can only use the existing asymmetric Brigade trust.
          // Never let a locally signed token claim to be a Brigade person.
          if (
            iss &&
            brigadeJwksByIss.has(iss) &&
            alg !== 'RS256' &&
            (hasAgentActorClaim(decoded?.payload) ||
              configService.get<string>('PROJECT_OPS_AGENT_ACTOR_ENABLED') === 'true')
          ) {
            done(new Error('Brigade agent actors must use RS256'));
            return;
          }

          // RS256 + Brigade-trusted-issuer -> per-issuer Brigade JWKS
          if (alg === 'RS256' && kid && iss && brigadeJwksByIss.has(iss)) {
            const client = brigadeJwksByIss.get(iss)!;
            client.getSigningKey(kid, (err, key) => {
              if (err || !key) {
                done(err || new Error('Brigade signing key not found'));
                return;
              }
              JwtStrategy.verifyPinned(token, key.getPublicKey(), ['RS256'], undefined, done);
            });
            return;
          }

          // An exact issuer match chooses its own discovery document and JWKS.
          if (alg === 'RS256' && kid) {
            if (typeof iss !== 'string' || !realmIssuers.has(iss)) {
              done(new Error('Untrusted JWT issuer'));
              return;
            }
            const clientPromise =
              configuredIssuers === undefined
                ? Promise.resolve(jwks)
                : JwtStrategy.discoverJwks(iss, discoveredClients);
            clientPromise
              .then((client) =>
                client?.getSigningKey(kid, (err, key) => {
                  if (err || !key) {
                    done(err || new Error('signing key not found'));
                    return;
                  }
                  JwtStrategy.verifyPinned(token, key.getPublicKey(), ['RS256'], iss, done);
                }),
              )
              .catch(done);
            return;
          }

          // Default: locally-signed HS256 JWT. Any other algorithm is refused
          // before Passport sees a key.
          if (alg !== 'HS256') {
            done(new Error('Unsupported JWT algorithm'));
            return;
          }
          // Only the separate session key can make a local JWT H1. A marker
          // forged with the shared machine key remains a valid machine JWT.
          if (
            webSessionSecret &&
            webSessionSecret !== localSecret &&
            decoded?.payload?.po_session === true
          ) {
            JwtStrategy.verifyPinned(token, webSessionSecret, ['HS256'], undefined, (err) => {
              if (!err) {
                request.localWebSessionVerified = true;
                done(null, webSessionSecret);
              } else {
                JwtStrategy.verifyPinned(token, localSecret, ['HS256'], undefined, done);
              }
            });
            return;
          }
          JwtStrategy.verifyPinned(token, localSecret, ['HS256'], undefined, done);
        } catch (err) {
          done(err);
        }
      },
    });

    this.localSecret = localSecret;
    this.realmIssuers = realmIssuers;
    this.brigadeJwksByIss = brigadeJwksByIss;
    this.brigadeTrustedIssuers = new Set(brigadeJwksByIss.keys());
    this.brigadeExpectedAudience = brigadeExpectedAudience;
    this.keycloakEnforceAudience = keycloakEnforceAudience;
    this.keycloakExpectedAudiences = keycloakExpectedAudiences;
    this.oidcIssuerAudiences = oidcIssuerAudiences;
    this.keycloakMaxTokenLifetimeSeconds = keycloakMaxTokenLifetimeSeconds;
    this.federationActors = federationActors;

    if (realmIssuers.size) {
      this.logger.log(`OIDC JWT validation enabled for ${realmIssuers.size} issuer(s)`);
      if (this.keycloakEnforceAudience) {
        this.logger.log(
          `Keycloak audience binding ENFORCED: default azp/aud list [${[...this.keycloakExpectedAudiences].join(', ')}], ${this.oidcIssuerAudiences.size} issuer override(s)`,
        );
      } else {
        this.logger.warn(
          'Keycloak audience binding DISABLED (KEYCLOAK_ENFORCE_AUDIENCE=false): trusted OIDC tokens are accepted regardless of target client',
        );
      }
    } else {
      this.logger.log(
        'Keycloak realm JWT validation disabled (KEYCLOAK_URL/KEYCLOAK_REALM not set)',
      );
    }
    if (brigadeJwksByIss.size > 0) {
      this.logger.log(
        `Brigade federation JWT validation enabled for ${brigadeJwksByIss.size} issuer(s): ${[...brigadeJwksByIss.keys()].join(', ')}`,
      );
    } else {
      this.logger.log('Brigade federation JWT validation disabled (BRIGADE_TRUSTED_ISSUERS unset)');
    }
  }

  private static buildJwksUri(config: ConfigService): string | null {
    const base = (config.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
    const realm = config.get<string>('KEYCLOAK_REALM');
    if (!base || !realm) return null;
    return `${base}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/certs`;
  }

  private static discoverJwks(
    issuer: string,
    clients: Map<string, Promise<JwksClient>>,
  ): Promise<JwksClient> {
    const cached = clients.get(issuer);
    if (cached) return cached;
    const pending = (async () => {
      const issuerUrl = new URL(issuer);
      if (
        issuerUrl.protocol !== 'https:' ||
        issuerUrl.search ||
        issuerUrl.hash ||
        issuerUrl.username ||
        issuerUrl.password
      ) {
        throw new Error('Invalid trusted OIDC issuer URL');
      }
      const response = await fetch(
        `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
        {
          signal: AbortSignal.timeout(OIDC_DISCOVERY_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw new Error('OIDC discovery failed');
      const document: unknown = await response.json();
      if (!document || typeof document !== 'object')
        throw new Error('Invalid OIDC discovery document');
      const metadata = document as { issuer?: unknown; jwks_uri?: unknown };
      if (metadata.issuer !== issuer || typeof metadata.jwks_uri !== 'string') {
        throw new Error('OIDC discovery issuer mismatch');
      }
      const jwksUrl = new URL(metadata.jwks_uri);
      if (
        jwksUrl.protocol !== 'https:' ||
        jwksUrl.origin !== issuerUrl.origin ||
        jwksUrl.username ||
        jwksUrl.password
      ) {
        throw new Error('Invalid OIDC JWKS URL');
      }
      return jwksClient({
        jwksUri: jwksUrl.href,
        cache: true,
        cacheMaxAge: 10 * 60 * 1000,
        rateLimit: true,
        jwksRequestsPerMinute: 12,
      });
    })();
    clients.set(issuer, pending);
    pending.catch(() => clients.delete(issuer));
    return pending;
  }

  /**
   * Verify with a branch-specific algorithm before Passport's shared hybrid
   * verifier runs. This keeps the existing local-session and Brigade paths
   * compatible while pinning Keycloak access tokens to RS256.
   */
  private static verifyPinned(
    token: string,
    secretOrKey: string | Buffer,
    algorithms: Algorithm[],
    issuer: string | undefined,
    done: (err: any, secretOrKey?: string | Buffer) => void,
  ): void {
    const options: VerifyOptions = { algorithms };
    if (issuer) options.issuer = issuer;
    try {
      jsonwebtoken.verify(token, secretOrKey, options, (error) => {
        if (error) {
          done(error);
          return;
        }
        done(null, secretOrKey);
      });
    } catch (error) {
      done(error);
    }
  }

  /**
   * The canonical `iss` Keycloak stamps on realm tokens:
   * `<KEYCLOAK_URL>/realms/<KEYCLOAK_REALM>`. Used to positively identify a
   * realm token in validate() (so the audience gate runs ONLY for realm
   * tokens, never for local HS256 sessions whose `iss` is unset/different).
   */
  private static buildRealmIssuer(config: ConfigService): string | null {
    const base = (config.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
    const realm = config.get<string>('KEYCLOAK_REALM');
    if (!base || !realm) return null;
    return `${base}/realms/${realm}`;
  }

  private static readBoolEnv(value: string | undefined, fallback: boolean): boolean {
    if (value == null || value === '') return fallback;
    const s = value.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    return fallback;
  }

  /**
   * Allow-list of acceptable Keycloak `azp`/`aud` values for a realm token.
   * Defaults to the PO Keycloak client id (KEYCLOAK_CLIENT_ID, itself defaulting
   * to 'project-ops') so dogfood keeps working with zero new env. Override with
   * KEYCLOAK_EXPECTED_AUDIENCES (CSV) to accept additional clients (e.g. a
   * separate public-facing client id) — it is unioned with the client id.
   */
  private static buildKeycloakExpectedAudiences(config: ConfigService): Set<string> {
    const clientId = config.get<string>('KEYCLOAK_CLIENT_ID') || 'project-ops';
    const raw = config.get<string>('KEYCLOAK_EXPECTED_AUDIENCES');
    const set = new Set<string>([clientId]);
    if (raw) {
      for (const a of raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        set.add(a);
      }
    }
    return set;
  }

  /** Optional exact-issuer audience overrides. Unlisted issuers use the legacy list. */
  private static buildOidcIssuerAudiences(
    config: ConfigService,
    trustedIssuers: Set<string>,
  ): Map<string, Set<string>> {
    const raw = config.get<string>('OIDC_ISSUER_AUDIENCES')?.trim();
    const audiences = new Map<string, Set<string>>();
    if (!raw) return audiences;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('OIDC_ISSUER_AUDIENCES must be a JSON object');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('OIDC_ISSUER_AUDIENCES must be a JSON object');
    }
    for (const [issuer, values] of Object.entries(parsed)) {
      if (
        !trustedIssuers.has(issuer) ||
        !Array.isArray(values) ||
        values.length === 0 ||
        values.some((value) => typeof value !== 'string' || !value.trim())
      ) {
        throw new Error(`Invalid OIDC_ISSUER_AUDIENCES entry for ${issuer}`);
      }
      audiences.set(issuer, new Set(values));
    }
    return audiences;
  }

  private static readMaxTokenLifetime(value: string | undefined): number {
    if (value == null || value.trim() === '') return 86400;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 86400;
  }

  /** Return false for a missing timestamp unless the lifetime check is disabled. */
  static keycloakTokenLifetimeWithinLimit(
    iat: unknown,
    exp: unknown,
    maxLifetimeSeconds: number,
  ): boolean {
    if (maxLifetimeSeconds === 0) return true;
    if (typeof iat !== 'number' || !Number.isFinite(iat)) return false;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return false;
    return exp - iat <= maxLifetimeSeconds;
  }

  /**
   * True iff the realm token presents an accepted client identity. Keycloak's
   * default token layout puts the OAuth client in `azp` (authorized party) and
   * often only `account` (the realm's default client) in `aud` — so a token
   * legitimately minted for PO frequently has `aud: "account"` and
   * `azp: "project-ops"`. We therefore accept a match in EITHER claim: `azp`
   * (preferred, single string) OR any entry of `aud` (string | string[]).
   * To bind a true `aud=project-ops`, add the PO client to the token's audience
   * in Keycloak (a dedicated audience mapper or the client's own scope); this
   * check passes for that layout too.
   */
  static keycloakAudienceMatches(aud: unknown, azp: unknown, expected: Set<string>): boolean {
    if (typeof azp === 'string' && expected.has(azp)) return true;
    if (typeof aud === 'string' && expected.has(aud)) return true;
    if (Array.isArray(aud)) {
      for (const a of aud) {
        if (typeof a === 'string' && expected.has(a)) return true;
      }
    }
    return false;
  }

  /**
   * Build a per-issuer JWKS client map from BRIGADE_TRUSTED_ISSUERS.
   * Each issuer's JWKS is fetched from `<iss>/.well-known/jwks.json` by
   * convention (matches the Brigade federation spec). Default is the
   * customer-facing prod broker. Set the env to "" to disable.
   */
  private static buildBrigadeJwksClients(config: ConfigService): Map<string, JwksClient> {
    const raw = config.get<string>('BRIGADE_TRUSTED_ISSUERS');
    const source = raw === undefined || raw === null ? 'https://brigade.unicorncommander.ai' : raw;
    const issuers = source
      .split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean);

    const map = new Map<string, JwksClient>();
    for (const iss of issuers) {
      map.set(
        iss,
        jwksClient({
          jwksUri: `${iss}/.well-known/jwks.json`,
          cache: true,
          cacheMaxAge: 10 * 60 * 1000, // 10 minutes
          rateLimit: true,
          jwksRequestsPerMinute: 12,
        }),
      );
    }
    return map;
  }

  /**
   * Audience-binding check (ported from the retired BrigadeJwtVerifier's
   * `validateClaims`). A federation token minted for another app
   * (`aud=accounting-ops`, etc.) MUST be rejected by Project-Ops even though
   * its signature + issuer verify — this is the cross-app fence in
   * SUITE-IDENTITY §9.4. `aud` may be a string or an array (RFC 7519).
   */
  static audienceMatches(aud: unknown, expected: string): boolean {
    if (Array.isArray(aud)) return aud.includes(expected);
    return aud === expected;
  }

  async validate(requestOrPayload: any, payloadMaybe?: any): Promise<User> {
    try {
      // Keep direct/unit callers compatible with the historical validate(payload)
      // shape while Passport calls validate(request, payload) when
      // passReqToCallback is enabled.
      const request = payloadMaybe === undefined ? undefined : requestOrPayload;
      const payload = payloadMaybe === undefined ? requestOrPayload : payloadMaybe;
      // Brigade federation tokens are bound to a single app by `aud`. We only
      // reach validate() after the signature + issuer already verified, so any
      // token whose `iss` is a trusted Brigade broker is a federation token:
      // enforce that its audience is THIS app before resolving the user. (Local
      // HS256 + Keycloak-realm tokens have a non-Brigade `iss` and are
      // unaffected — they carry no app-scoped `aud`.)
      const issuer: string | undefined = payload?.iss;
      const brigadeIssuer = typeof issuer === 'string' && this.brigadeTrustedIssuers.has(issuer);
      // Reserve the agent shape on every route, including when the flag is off.
      // While enabled, all Brigade MCP requests must satisfy the pilot contract;
      // missing/malformed act must not fall through to legacy human resolution.
      if (
        hasAgentActorClaim(payload) ||
        (brigadeIssuer && this.agentActors?.isEnabled() && request && isMcpRequest(request))
      ) {
        if (!brigadeIssuer || !this.agentActors) {
          throw new ForbiddenException('Untrusted or disabled agent actor');
        }
        return await this.agentActors.authorize(request, payload);
      }
      if (brigadeIssuer) {
        if (!JwtStrategy.audienceMatches(payload?.aud, this.brigadeExpectedAudience)) {
          this.logger.warn(
            `Rejected Brigade token: aud=${JSON.stringify(payload?.aud)} != ${this.brigadeExpectedAudience}`,
          );
          throw new UnauthorizedException('Token audience is not project-ops');
        }
      } else if (
        // Keycloak realm token (signature already verified against the realm
        // JWKS). The uchub realm is shared across the suite, so we MUST also
        // bind the token to THIS app by its `azp`/`aud` — otherwise a token
        // minted for a sibling client in the same realm would be accepted
        // (cross-app confused-deputy). Gated by KEYCLOAK_ENFORCE_AUDIENCE.
        //
        // Exception: a MACHINE client-credentials token whose azp/client_id
        // is on PROJECT_OPS_FEDERATION_ACTORS (and has no human session) is
        // the documented federation write proof. Those tokens typically have
        // azp=<sibling> and aud=account; rejecting them here would make the
        // allow-list unreachable. A HUMAN token from a sibling client is
        // still rejected.
        typeof issuer === 'string' &&
        this.realmIssuers.has(issuer)
      ) {
        if (this.keycloakEnforceAudience) {
          const expectedAudiences =
            this.oidcIssuerAudiences.get(issuer) ?? this.keycloakExpectedAudiences;
          const matchesPo = JwtStrategy.keycloakAudienceMatches(
            payload?.aud,
            payload?.azp,
            expectedAudiences,
          );
          const actorId = readActorClientId(payload);
          const machineFederationActor =
            !isHumanSessionPayload(payload) && !!actorId && this.federationActors.has(actorId);
          if (!matchesPo && !machineFederationActor) {
            this.logger.warn(
              `Rejected Keycloak realm token: azp=${JSON.stringify(payload?.azp)} aud=${JSON.stringify(payload?.aud)} matches none of [${[...expectedAudiences].join(', ')}] and is not an allow-listed machine actor`,
            );
            throw new UnauthorizedException('Token is not authorized for project-ops');
          }
        }
        if (
          !JwtStrategy.keycloakTokenLifetimeWithinLimit(
            payload?.iat,
            payload?.exp,
            this.keycloakMaxTokenLifetimeSeconds,
          )
        ) {
          this.logger.warn(
            `Rejected Keycloak realm token: azp=${JSON.stringify(payload?.azp)} sub=${JSON.stringify(payload?.sub)} iat=${JSON.stringify(payload?.iat)} exp=${JSON.stringify(payload?.exp)} exceeds KEYCLOAK_MAX_TOKEN_LIFETIME_SECONDS=${this.keycloakMaxTokenLifetimeSeconds}`,
          );
          throw new UnauthorizedException('Keycloak token lifetime is not allowed');
        }
      }

      const user = await this.authService.validateJwtPayload(
        payload as JwtPayload,
        extractBearerToken(request),
      );
      // Surface the suite-canonical workspace/tenant claim (if any) on the
      // resolved user so the tenancy seam (WorkspaceContextService /
      // @CurrentWorkspace) can scope rows without trusting an HTTP header.
      // Tokens that don't carry it fall back to DEFAULT_WORKSPACE_ID.
      const augmented = user as User & {
        __workspaceClaim?: string | null;
        __ucUid?: string | null;
      };
      // Invitation management is an interactive session operation. The marker
      // is derived only after signature verification, never from request input.
      const machine =
        !!payload?.act ||
        !!payload?.client_id ||
        !!payload?.clientId ||
        String(payload?.preferred_username || '').startsWith('service-account-');
      const localSession = !issuer;
      const realmSession =
        typeof issuer === 'string' &&
        this.realmIssuers.has(issuer) &&
        !!(payload?.sid || payload?.session_state) &&
        JwtStrategy.keycloakAudienceMatches(
          payload?.aud,
          payload?.azp,
          this.oidcIssuerAudiences.get(issuer) ?? this.keycloakExpectedAudiences,
        );
      (augmented as any).__invitationSession = !machine && (localSession || realmSession);
      augmented.__workspaceClaim = payload?.workspace_id ?? payload?.tenant_id ?? null;
      // The acting uchub subject for app.uc_uid attribution + Membership key.
      augmented.__ucUid =
        issuer && user.keycloakId
          ? user.keycloakId
          : typeof payload?.sub === 'string'
            ? payload.sub
            : null;
      return user;
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException) {
        throw error;
      }
      this.logger.warn(`JWT validation failed: ${(error as Error).message ?? 'unknown'}`);
      throw new UnauthorizedException('Invalid token');
    }
  }
}

function extractBearerToken(request: any): string | undefined {
  const header = request?.headers?.authorization ?? request?.headers?.Authorization;
  if (typeof header !== 'string') return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}
