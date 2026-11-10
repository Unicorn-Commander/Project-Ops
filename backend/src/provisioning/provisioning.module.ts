import { Module } from '@nestjs/common';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisioningController } from './provisioning.controller';
import { ProvisioningService } from './provisioning.service';

@Module({
  controllers: [ProvisioningController],
  providers: [ProvisioningService, ProvisioningAccessGuard],
})
export class ProvisioningModule {}
