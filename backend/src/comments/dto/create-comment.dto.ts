import { IsString, IsNotEmpty, IsBoolean, IsOptional, IsObject } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { StrictBoolean } from '../../common/validation/strict-boolean';

export class CreateCommentDto {
  @ApiProperty({ example: 'project-uuid' })
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @ApiProperty({ example: 'This is a comment on the project' })
  @IsString()
  @IsNotEmpty()
  content: string;

  @ApiProperty({ example: false, required: false })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  isInternal?: boolean;

  @ApiProperty({ required: false, type: Object })
  @IsObject()
  @IsOptional()
  metadata?: any;
}
