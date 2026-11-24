import { IsNotEmpty, IsString, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class ClientSignupDto {
  @ApiProperty({
    example: 'SecurePassword123!',
    description: 'Password must be at least 8 characters',
  })
  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  password: string;

  @ApiProperty({
    example: 'SecurePassword123!',
    description: 'Must match the password field',
  })
  @IsString()
  @MinLength(8, { message: 'Confirm password must be at least 8 characters long' })
  confirmPassword: string;
}

/**
 * PO-TOK-URL: body of POST /auth/client-signup. The invitation token travels
 * in the body so it never appears in a request URL (proxy access logs, the
 * request logger, the Sentry http.url tag).
 */
export class ClientSignupWithTokenDto extends ClientSignupDto {
  @ApiProperty({ description: 'Invitation token from the signup link' })
  @IsString()
  @IsNotEmpty()
  token: string;
}
