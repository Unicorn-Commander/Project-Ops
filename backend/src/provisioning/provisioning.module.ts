import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { JtiReplayStore } from './jti-replay-store';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisioningController } from './provisioning.controller';
import { ProvisioningService } from './provisioning.service';

@Module({
  imports: [AuditModule],
  controllers: [ProvisioningController],
  providers: [
    ProvisioningService,
    ProvisioningAccessGuard,
    { provide: JtiReplayStore, useFactory: () => new JtiReplayStore() },
  ],
})
export class ProvisioningModule {}
