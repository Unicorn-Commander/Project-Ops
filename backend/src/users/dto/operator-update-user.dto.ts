import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { StrictBoolean } from '../../common/validation/strict-boolean';

/**
 * Body of `PATCH /operator/users/:id` (InstanceOperatorGuard): global account
 * edits by the instance operator. Explicit allow-list; deliberately WITHOUT
 *   - `password` / `forcePasswordChange`: use `POST /users/:id/reset-password`
 *     and `PATCH /users/:id/force-password-change`, which hash and notify;
 *   - `keycloakId`: the SSO link is owned by the sign-in flow
 *     (AuthService.validateKeycloakUser) and is also the Membership key, so
 *     rewriting it on a live account would orphan every membership row.
 */
export class OperatorUpdateUserDto {
  @ApiProperty({ example: 'user@example.com', required: false })
  @IsEmail()
  @IsOptional()
  email?: string;

  @ApiProperty({ example: 'johndoe', required: false })
  @IsString()
  @MinLength(3)
  @IsOptional()
  username?: string;

  @ApiProperty({ example: 'John', required: false })
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  firstName?: string;

  @ApiProperty({ example: 'Doe', required: false })
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  lastName?: string;

  @ApiProperty({ enum: UserRole, required: false })
  @IsEnum(UserRole)
  @IsOptional()
  role?: UserRole;

  @ApiProperty({ required: false })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  /**
   * Whether this row may sign in with a local password although it is
   * SSO-linked (operator-created local accounts). Operator only: it is the
   * single exception to "SSO-linked accounts sign in through SSO".
   */
  @ApiProperty({ required: false })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  localLoginAllowed?: boolean;
}
