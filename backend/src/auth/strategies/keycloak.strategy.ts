import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Request } from 'express';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-oauth2';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth.service';
import { KeycloakStateStore } from './keycloak-state';

@Injectable()
export class KeycloakStrategy extends PassportStrategy(Strategy, 'keycloak') {
  private readonly logger = new Logger(KeycloakStrategy.name);
  private readonly userinfoURL: string;
  private readonly stateStore: KeycloakStateStore;

  constructor(
    private configService: ConfigService,
    private authService: AuthService,
  ) {
    const localMode = configService.get('PROJECT_OPS_AUTH_MODE') === 'local';
    const keycloakUrl = localMode
      ? 'http://127.0.0.1/disabled'
      : configService.get('KEYCLOAK_URL', 'http://uchub-keycloak:8080');
    const realm = configService.get('KEYCLOAK_REALM', 'uchub');
    const callbackURL = configService.get(
      'KEYCLOAK_CALLBACK_URL',
      '/api/v1/auth/keycloak/callback',
    );

    // PO-SSO-1: state + PKCE (S256) against login CSRF. The app runs no
    // express-session, so the (state, code_verifier) pair lives in a
    // short-lived signed __Host- cookie (see KeycloakStateStore) instead of
    // the built-in session stores. The signing key is derived from
    // JWT_SECRET (the existing app secret) under a domain-separated label.
    // PO-SSO-1: state + PKCE (S256) against login CSRF. The app runs no
    // express-session, so the (state, code_verifier) pair lives in a
    // short-lived signed __Host- cookie (see KeycloakStateStore) instead of
    // the built-in session stores. The signing key is derived from
    // JWT_SECRET (the existing app secret) under a domain-separated label.
    const stateStore = new KeycloakStateStore(configService.get<string>('JWT_SECRET') ?? '');

    super({
      authorizationURL: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/auth`,
      tokenURL: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`,
      clientID: localMode ? 'local-auth-disabled' : configService.get('KEYCLOAK_CLIENT_ID'),
      clientSecret: configService.get('KEYCLOAK_CLIENT_SECRET'),
      callbackURL,
      scope: ['openid', 'profile', 'email'],
      state: true,
      pkce: 'S256',
      store: stateStore,
    });

    this.userinfoURL = `${keycloakUrl}/realms/${realm}/protocol/openid-connect/userinfo`;
  }

  authenticate(req: Request, options?: any): void {
    if (this.configService.get('PROJECT_OPS_AUTH_MODE') === 'local') {
      throw new ServiceUnavailableException('OIDC is disabled; sign in with email and password');
    }
    super.authenticate(req, options);
  }

  async validate(accessToken: string, refreshToken: string, profile: any): Promise<any> {
    // passport-oauth2 does not fetch userinfo automatically,
    // so we call the Keycloak userinfo endpoint to get the full profile.
    let userProfile = profile;

    try {
      const response = await fetch(this.userinfoURL, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (response.ok) {
        userProfile = await response.json();
      } else {
        this.logger.warn(
          `Failed to fetch userinfo from Keycloak: ${response.status} ${response.statusText}`,
        );
      }
    } catch (error) {
      // Log only a status + error code: the raw fetch error can carry the request
      // URL / cause chain, which must not reach the logs verbatim.
      const err = error as any;
      const status = err?.status ?? err?.statusCode ?? err?.response?.status ?? 'n/a';
      const code = err?.cause?.code ?? err?.code ?? err?.name ?? 'unknown';
      this.logger.error(`Error fetching Keycloak userinfo (status=${status} code=${code})`);
    }

    const keycloakId = userProfile.sub || userProfile.id;
    // Forward this login's uchub access token so the (optional) Ops-Center
    // entitlements gate can verify the org's Project-Ops entitlement. This is
    // the interactive SSO login, so the token is a real uchub Bearer; the gate
    // is re-checked here on every login. Harmless when the gate is unarmed.
    const user = await this.authService.validateKeycloakUser(keycloakId, userProfile, accessToken);

    return user;
  }
}
