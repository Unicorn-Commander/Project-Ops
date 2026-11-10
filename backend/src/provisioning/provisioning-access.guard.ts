import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { unauthorizedProblem } from '../common/http/problem-document';
import { provisioningEnabled } from '../common/workspace/feature-flags';
import { verifyProvisioningServiceJwt } from './service-jwt';

const DEFAULT_AUDIENCE = 'project-ops';

/**
 * Hides the provisioning routes until PROVISIONING_ENABLED is on, then
 * requires an Ops-Center service JWT. User JWTs are not consulted here; the
 * controller is @Public() so the global user guard does not consume this token.
 */
@Injectable()
export class ProvisioningAccessGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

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
    (request as Request & { provisioningServiceJwt?: unknown }).provisioningServiceJwt =
      result.payload;
    return true;
  }
}

function readBearer(request: Request): string | undefined {
  const header = request.headers?.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
