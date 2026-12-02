import { IsIn, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class ResolveStuckClaimDto {
  @ApiProperty({ description: 'The claim:<uuid> ref from the stuck-claims list.' })
  @IsString()
  claimRef!: string;

  @ApiProperty({ enum: ['release', 'attach'] })
  @IsIn(['release', 'attach'])
  action!: 'release' | 'attach';

  @ApiProperty({ required: false, description: 'Accounting-Ops invoice id (attach only).' })
  @IsString()
  @IsOptional()
  aoInvoiceId?: string;
}
