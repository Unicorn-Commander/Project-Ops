import { AsyncLocalStorage } from 'node:async_hooks';
import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response, NextFunction } from 'express';
import { isHumanSessionPayload } from '../common/workspace/federation-token';

export const LOCAL_WEB_SESSION_CLAIM = 'po_session';
export type CallerClass = 'H1' | 'H-OTHER' | 'P' | 'M';
type CallerRequest = Request & {
  callerClass?: CallerClass;
  pat?: unknown;
  provisioningServiceJwt?: unknown;
  verifiedJwt?: { alg: string; payload: Record<string, unknown> };
  localWebSessionVerified?: boolean;
};

export const requestContext = new AsyncLocalStorage<{ request: CallerRequest }>();

export function webAppSessionContext(req: Request, _res: Response, next: NextFunction): void {
  requestContext.run({ request: req as CallerRequest }, next);
}

/**
 * Fenced: membership, credentials, webhooks, users and portal access.
 * Deliberately open: member weeklyCapacityHours and the caller's own
 * notificationPreferences.
 * Async work spawned inside an H1 request inherits H1 through AsyncLocalStorage;
 * no fenced work is currently spawned that way.
 * Call only after a guard has verified the bearer.
 */
export function classifyAuthenticatedRequest(
  req: CallerRequest,
  config: ConfigService,
): CallerClass {
  let callerClass: CallerClass = 'M';
  if (req.pat) {
    callerClass = 'P';
  } else if (!req.provisioningServiceJwt) {
    const verified = req.verifiedJwt;
    const payload = verified?.payload;
    const alg = verified?.alg;
    if (
      payload &&
      alg === 'HS256' &&
      payload[LOCAL_WEB_SESSION_CLAIM] === true &&
      req.localWebSessionVerified
    ) {
      callerClass = 'H1';
    } else if (payload && alg === 'RS256') {
      const issuer = `${(config.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '')}/realms/${config.get<string>('KEYCLOAK_REALM') || ''}`;
      const trusted = new Set([
        issuer,
        ...(config.get<string>('OIDC_TRUSTED_ISSUERS') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ]);
      if (trusted.has(payload.iss as string)) {
        callerClass = isHumanSessionPayload(payload)
          ? payload.azp === (config.get<string>('KEYCLOAK_CLIENT_ID') || 'project-ops')
            ? 'H1'
            : 'H-OTHER'
          : 'M';
      }
    }
  }
  req.callerClass = callerClass;
  return callerClass;
}

export function assertWebAppChange(): void {
  if (requestContext.getStore()?.request.callerClass !== 'H1') {
    throw new ForbiddenException('This change is only allowed from the Project-Ops web app');
  }
}
