import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { ProblemDocumentException, unauthorizedProblem } from '../common/http/problem-document';
import { provisioningEnabled } from '../common/workspace/feature-flags';
import { JtiReplayStore } from './jti-replay-store';
import { verifyProvisioningServiceJwt } from './service-jwt';
import { classifyAuthenticatedRequest } from '../auth/web-app-session';

const DEFAULT_AUDIENCE = 'project-ops';

/**
 * Hides the provisioning routes until PROVISIONING_ENABLED is on, then
 * requires an Ops-Center service JWT, each `jti` accepted once. User JWTs are not consulted here; the
 * controller is @Public() so the global user guard does not consume this token.
 */
@Injectable()
export class ProvisioningAccessGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly jtis: JtiReplayStore,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!provisioningEnabled((key) => this.config.get<string>(key))) {
      throw new NotFoundException();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const result = verifyProvisioningServiceJwt(readBearer(request), {
      secret: this.config.get<string>('PROVISIONING_JWT_SECRET'),
      publicKey: this.config.get<string>('PROVISIONING_JWT_PUBLIC_KEY'),
      audience: this.config.get<string>('PROVISIONING_JWT_AUDIENCE')?.trim() || DEFAULT_AUDIENCE,
      issuer: this.config.get<string>('PROVISIONING_JWT_ISSUER'),
    });
    if (!result.ok) {
      throw unauthorizedProblem(result.detail);
    }
    const claim = this.jtis.claim(String(result.payload.jti), Number(result.payload.exp));
    if (claim === 'replayed') {
      throw unauthorizedProblem('The token was already used.');
    }
    if (claim === 'full') {
      // Fail closed: never forget an unexpired jti to make room.
      throw new ProblemDocumentException({
        type: 'https://example.com/problems/replay-store-full',
        title: 'Service Unavailable',
        status: 503,
        detail: 'Too many service tokens in flight. Retry shortly.',
      });
    }
    (request as Request & { provisioningServiceJwt?: unknown }).provisioningServiceJwt =
      result.payload;
    classifyAuthenticatedRequest(request, this.config);
    return true;
  }
}

function readBearer(request: Request): string | undefined {
  const header = request.headers?.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
