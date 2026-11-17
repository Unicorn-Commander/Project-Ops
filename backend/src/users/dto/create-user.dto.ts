import { IsEmail, IsNotEmpty, IsString, IsOptional, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Body of `POST /users`: what a WORKSPACE admin may supply when creating a
 * member of their own workspace.
 *
 * SECURITY: `users` is the GLOBAL identity table and `UserRole` has no
 * workspace dimension, so a workspace admin (every Ops-Center org owner is a
 * global ADMIN after JIT sign-in) must never choose the global `role`, pre-link
 * a `keycloakId`, or set `isActive` here. Those fields live only on
 * `OperatorCreateUserDto` (instance-operator route). The service forces
 * `role = STAFF` for users created through this DTO. The global ValidationPipe
 * runs with `forbidNonWhitelisted`, so a body carrying any other key is a 400.
 */
export class CreateUserDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ example: 'johndoe' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  username: string;

  @ApiProperty({ example: 'John' })
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @ApiProperty({ example: 'Doe' })
  @IsString()
  @IsNotEmpty()
  lastName: string;

  @ApiProperty({ example: 'SecurePassword123!', minLength: 8, required: false })
  @IsString()
  @MinLength(8)
  @IsOptional()
  password?: string;
}
