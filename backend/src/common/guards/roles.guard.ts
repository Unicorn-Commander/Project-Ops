import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { effectiveRoleOf } from '../workspace/effective-role';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();

    // A trusted federation actor (confirmed + allow-listed by
    // FederationActorGuard, which set req.federationActor) has no human
    // UserRole; its authorization is the actor allow-list + route scope, a
    // stronger gate than a coarse role. Humans never have req.federationActor
    // set, so the human role check below is untouched.
    if (req.federationActor) {
      return true;
    }

    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles) {
      return true;
    }

    // The EFFECTIVE role in the resolved workspace (stamped by the global
    // WorkspaceMembershipGuard, which runs before any controller guard): a
    // workspace OWNER / ADMIN membership is app ADMIN here, a MANAGER
    // membership is app MANAGER, and a global ADMIN (instance operator) stays
    // ADMIN. Without a stamp (route skipped the membership guard, tenancy off)
    // this is exactly `user.role`, as before.
    const { user } = req;
    const effective = effectiveRoleOf(user);
    return requiredRoles.some((role) => effective === role);
  }
}
