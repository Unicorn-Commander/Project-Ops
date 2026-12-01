import { IsBoolean, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { StrictBoolean } from '../../common/validation/strict-boolean';

export class InviteClientDto {
  @ApiProperty({
    description: 'Send invitation email immediately',
    example: true,
    required: false,
  })
  @IsOptional()
  @StrictBoolean()
  @IsBoolean()
  sendEmail?: boolean = true;
}
