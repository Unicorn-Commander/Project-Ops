import { IsBoolean, IsEnum, IsOptional, IsString, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { CreateUserDto } from './create-user.dto';
import { StrictBoolean } from '../../common/validation/strict-boolean';

/**
 * Body of `POST /operator/users` (InstanceOperatorGuard): the instance operator
 * may additionally choose the GLOBAL role (the only route that can mint a
 * global ADMIN), pre-link an SSO identity, set the active flag, and set a
 * local password. This is the only create route that accepts a password:
 * from a customer workspace a planted password would survive a later SSO
 * link of the row (account pre-squatting).
 */
export class OperatorCreateUserDto extends CreateUserDto {
  @ApiProperty({ enum: UserRole, example: UserRole.STAFF, required: false })
  @IsEnum(UserRole)
  @IsOptional()
  role?: UserRole;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  keycloakId?: string;

  @ApiProperty({ example: true, required: false, default: true })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiProperty({ example: 'SecurePassword123!', minLength: 8, required: false })
  @IsString()
  @MinLength(8)
  @IsOptional()
  password?: string;

  /**
   * Operator-created local account: may sign in with its password even when
   * the row is (or later becomes) SSO-linked. Defaults to whether a password
   * was supplied. Every other SSO-linked row signs in through SSO only.
   */
  @ApiProperty({ required: false, default: false })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  localLoginAllowed?: boolean;
}
