import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import jsonwebtoken, { JwtPayload } from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { homeSummaryEnabled } from '../common/workspace/feature-flags';

export const HOME_CALLER_CLIENT_ID_DEFAULT = 'ops-center-home';

/**
 * Caller guard for GET /home-summary (HOME SUMMARY CONTRACT v1, DESKO-128 (2)).
 *
 * The ONLY caller this route accepts is the Ops-Center Home service account:
 * a Keycloak client_credentials token whose `azp` equals HOME_CALLER_CLIENT_ID
 * (default `ops-center-home`), verified against the app's EXISTING realm
 * issuer + JWKS — no new trust root, realm issuer only (never the Brigade
 * federation issuers), and NEVER the user-resolving JwtAuthGuard path: a
 * service token has no user, and the normal strategy JIT-provisions one
 * (jwt.strategy.ts validate -> AuthService.validateJwtPayload).
 *
 * Order of decisions (Kit, FINISHER-77):
 *  1. HOME_SUMMARY_ENABLED off -> 404 before auth, as if the route did not exist.
 *  2. Anything that is not a valid, unexpired, realm-signed RS256
 *     client_credentials token for the configured client -> 401
 *     { error: 'caller_not_allowed' }. No user is resolved either way.
 */
@Injectable()
export class HomeSummaryCallerGuard implements CanActivate {
  private readonly logger = new Logger(HomeSummaryCallerGuard.name);
  private jwks?: JwksClient;

  constructor(private readonly config: ConfigService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!homeSummaryEnabled((key) => this.config.get<string>(key))) {
      throw new NotFoundException();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const token = readBearer(request);
    if (!token) throw callerNotAllowed();

    const decoded = jsonwebtoken.decode(token, { complete: true });
    const alg = decoded?.header?.alg;
    const kid = decoded?.header?.kid;
    const claims = (
      typeof decoded?.payload === 'object' && decoded.payload !== null ? decoded.payload : {}
    ) as JwtPayload;
    const issuer = typeof claims.iss === 'string' ? claims.iss : undefined;

    // Realm RS256 only. An HS256 token claiming the realm issuer is the
    // algorithm-confusion case; a Brigade/federation issuer is out of scope
    // for this route (realm issuer only, per FINISHER-77).
    const realmIssuer = this.realmIssuer();
    if (alg !== 'RS256' || !kid || !issuer || !realmIssuer || issuer !== realmIssuer) {
      throw callerNotAllowed();
    }

    let payload: JwtPayload;
    try {
      const key = await this.signingKey(kid);
      payload = await new Promise<JwtPayload>((resolve, reject) => {
        jsonwebtoken.verify(
          token,
          key,
          { algorithms: ['RS256'], issuer: realmIssuer },
          (error, verified) =>
            error || !verified
              ? reject(error ?? new Error('verify failed'))
              : resolve(verified as JwtPayload),
        );
      });
    } catch (error) {
      this.logger.warn(`home-summary rejected caller token: ${(error as Error).message}`);
      throw callerNotAllowed();
    }

    const callerClientId =
      this.config.get<string>('HOME_CALLER_CLIENT_ID')?.trim() || HOME_CALLER_CLIENT_ID_DEFAULT;
    if (payload.azp !== callerClientId) throw callerNotAllowed();

    // client_credentials (service account) only. Keycloak stamps `client_id`
    // on machine tokens and `sid`/`session_state` on human sessions; a human
    // token minted for the same client must still be refused.
    if (payload.client_id !== callerClientId) throw callerNotAllowed();
    if (payload.sid || payload.session_state) throw callerNotAllowed();
    // A token acting on behalf of a user (Keycloak token-exchange `act`) is
    // not a plain client_credentials service token. Reject it.
    if (payload.act) throw callerNotAllowed();
    if (
      typeof payload.preferred_username === 'string' &&
      !payload.preferred_username.startsWith('service-account-')
    ) {
      throw callerNotAllowed();
    }

    (request as Request & { homeSummaryCaller?: { azp: string } }).homeSummaryCaller = {
      azp: callerClientId,
    };
    return true;
  }

  /** The canonical realm issuer this app already trusts (KEYCLOAK_URL/KEYCLOAK_REALM). */
  private realmIssuer(): string | null {
    const base = (this.config.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
    const realm = this.config.get<string>('KEYCLOAK_REALM');
    if (!base || !realm) return null;
    return `${base}/realms/${realm}`;
  }

  private signingKey(kid: string): Promise<string> {
    if (!this.jwks) {
      const base = (this.config.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
      const realm = this.config.get<string>('KEYCLOAK_REALM') || '';
      this.jwks = jwksClient({
        jwksUri: `${base}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/certs`,
        cache: true,
        cacheMaxAge: 10 * 60 * 1000,
        rateLimit: true,
        jwksRequestsPerMinute: 12,
      });
    }
    const client = this.jwks;
    return new Promise((resolve, reject) => {
      client.getSigningKey(kid, (error, key) => {
        if (error || !key) {
          reject(error ?? new Error('signing key not found'));
          return;
        }
        resolve(key.getPublicKey());
      });
    });
  }
}

function callerNotAllowed(): UnauthorizedException {
  return new UnauthorizedException({ error: 'caller_not_allowed' });
}

function readBearer(request: Request): string | undefined {
  const header = request.headers?.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
