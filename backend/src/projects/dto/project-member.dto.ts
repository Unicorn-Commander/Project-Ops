import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProjectRole } from '@prisma/client';
import { IsEmail, IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Add an EXISTING workspace member to one project, or change their role on
 * it. Name the person by `userKey` (from the workspace roster) or by `email`,
 * not both.
 */
export class AddProjectMemberDto {
  @ApiPropertyOptional({ description: 'The membership key of the person (from the roster).' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  userKey?: string;

  @ApiPropertyOptional({ description: 'The e-mail address of an existing workspace member.' })
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  email?: string;

  @ApiProperty({ enum: ProjectRole, example: ProjectRole.PROJECT_CONTRIBUTOR })
  @IsEnum(ProjectRole)
  role: ProjectRole;
}
