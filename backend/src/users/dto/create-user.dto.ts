import { IsEmail, IsNotEmpty, IsString, MinLength } from 'class-validator';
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
 *
 * No `password` either (invite-style create: email and names only). A
 * workspace admin who could plant a password on a row with a then-unused
 * email could wait for the real owner of that email to sign in through SSO,
 * which links the row, and then open the linked account with the planted
 * password (account pre-squatting). The person signs in through SSO, or the
 * instance operator sets a password through `/operator/users`.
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
}
