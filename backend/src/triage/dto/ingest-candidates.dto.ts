import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_INGEST_ITEMS, MAX_ITEM_TEXT_CHARS } from '../triage.service';

/**
 * PO-DOS-L4b: the `POST /triage/ingest` body, promoted from the inline type
 * `triage.controller.ts` had into a class DTO so the global ValidationPipe
 * actually checks it. Field names and optionality match the service's
 * `CandidateItem` exactly; the free-text strings get the same caps the service
 * already enforced (`MAX_ITEM_TEXT_CHARS` for text) plus the repo's id/owner
 * convention (255) for the rest. `items` is capped at `MAX_INGEST_ITEMS`.
 *
 * Caps chosen so no real caller (MCP `submit_candidate_action_items`, the
 * Meeting-Ops bridge, the frontend) is refused: see the task report.
 */
export class IngestCandidateItemDto {
  @ApiProperty({ description: 'Candidate action item text.', maxLength: MAX_ITEM_TEXT_CHARS })
  @IsString()
  @MaxLength(MAX_ITEM_TEXT_CHARS)
  text: string;

  @ApiPropertyOptional({ description: 'Free-text owner (e.g. a diarized speaker label).' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  owner?: string;

  @ApiPropertyOptional({ description: 'Source type (per item, overrides the body-level one).' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  sourceType?: string;

  @ApiPropertyOptional({
    description: 'Stable id from the source (e.g. meeting-ops action_items.id) for idempotency.',
  })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  sourceActionItemId?: string;

  @ApiPropertyOptional({
    description: 'Opaque source reference (e.g. meetingDate / meetingTitle). Free-form object.',
  })
  @IsObject()
  @IsOptional()
  sourceRef?: Record<string, any>;
}

export class IngestCandidatesDto {
  @ApiProperty({ type: [IngestCandidateItemDto], maxItems: MAX_INGEST_ITEMS })
  @IsArray()
  @ArrayMaxSize(MAX_INGEST_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => IngestCandidateItemDto)
  items: IngestCandidateItemDto[];

  @ApiPropertyOptional({ description: 'Default source type for items that do not name one.' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  sourceType?: string;
}
