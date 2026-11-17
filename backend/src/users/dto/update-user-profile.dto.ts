import { IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Body of `PATCH /users/:id`: the ONLY fields a workspace-scoped caller may
 * change on a member of their workspace. Display fields, nothing else.
 *
 * This is a deliberate allow-list (not `PartialType(CreateUserDto)`): the
 * identity/credential fields (`email`, `username`, `password`, `keycloakId`,
 * `role`, `isActive`, `forcePasswordChange`) are GLOBAL and were reachable by
 * any tenant admin, which let the owner of one customer workspace take over
 * any account shared into it. With the global `forbidNonWhitelisted`
 * ValidationPipe, a body that carries any of those keys is rejected with 400
 * before the handler runs. Global edits: `OperatorUpdateUserDto`.
 */
export class UpdateUserProfileDto {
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
}
