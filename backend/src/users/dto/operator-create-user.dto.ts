import { IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { CreateUserDto } from './create-user.dto';

/**
 * Body of `POST /operator/users` (InstanceOperatorGuard): the instance operator
 * may additionally choose the GLOBAL role (the only route that can mint a
 * global ADMIN), pre-link an SSO identity, and set the active flag.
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
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}
