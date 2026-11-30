import { IsOptional, IsBoolean } from 'class-validator';
import { PartialType } from '@nestjs/swagger';
import { CreateDocumentDto } from './create-document.dto';
import { StrictBoolean } from '../../common/validation/strict-boolean';

export class UpdateDocumentDto extends PartialType(CreateDocumentDto) {
  @IsOptional()
  @StrictBoolean()
  @IsBoolean()
  isClientVisible?: boolean;
}
