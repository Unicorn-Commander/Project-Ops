import { UserRole } from '@prisma/client';

/**
 * INTERNAL write shape accepted by `UsersService.update()`. This is NOT a route
 * body any more: every field a request can set is declared on an explicit
 * per-caller allow-list DTO (`UpdateUserProfileDto` for workspace admins,
 * `OperatorUpdateUserDto` for the instance operator), and the credential
 * fields below are written only by AuthService's password flows (which pass an
 * already-hashed `password`).
 */
export interface UpdateUserDto {
  email?: string;
  username?: string;
  firstName?: string;
  lastName?: string;
  role?: UserRole;
  keycloakId?: string;
  isActive?: boolean;
  /** bcrypt hash; callers hash before calling update(). */
  password?: string;
  forcePasswordChange?: boolean;
  /** Operator only (OperatorUpdateUserDto / OperatorCreateUserDto). */
  localLoginAllowed?: boolean;
}
