import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { map } from 'rxjs/operators';
import { GUEST_ACCESS_KEY, GuestAccessMeta } from './guest-access.decorator';
import { redactForGuest } from './guest-view';
import { isGuest, ProjectCaller } from './project-visibility';

/**
 * Redacts project-scoped responses for a workspace GUEST (no addresses, no
 * money). GuestAccessGuard stashes the caller on the request; for everyone who
 * is not a guest this interceptor does nothing at all.
 */
@Injectable()
export class GuestViewInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const caller: ProjectCaller | undefined = req?.projectCaller;
    if (!caller || !isGuest(caller)) return next.handle();
    const meta = this.reflector.getAllAndOverride<GuestAccessMeta | undefined>(GUEST_ACCESS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // `self` routes return the guest's own account data; leave it whole.
    if (meta?.scope === 'self') return next.handle();
    return next.handle().pipe(map(redactForGuest));
  }
}
