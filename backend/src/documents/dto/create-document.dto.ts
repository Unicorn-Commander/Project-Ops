import { IsString, IsNotEmpty, IsOptional, IsArray } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Metadata-only document record. Storage fields (s3Key, s3Bucket) are owned by
 * the server and are deliberately NOT declared here, so the global
 * ValidationPipe (whitelist + forbidNonWhitelisted) rejects them with 400 on
 * POST and, via PartialType, on PATCH.
 *
 * F87-145-DTO: status, fileSize and mimeType left the DTO too. Status comes
 * from the flow (this record has no object behind it, so the server writes
 * PENDING; upload flows write UPLOADED themselves) and the real size and type
 * come from the stored object once one exists. A client-sent value for any of
 * them is refused by the same whitelist pipe.
 */
export class CreateDocumentDto {
  @ApiProperty({ example: 'project-uuid' })
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @ApiProperty({ example: 'project-deliverable.pdf' })
  @IsString()
  @IsNotEmpty()
  fileName: string;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({ required: false, type: [String] })
  @IsArray()
  @IsOptional()
  tags?: string[];
}
