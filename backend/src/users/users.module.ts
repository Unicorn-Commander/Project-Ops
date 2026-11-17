import { Module, forwardRef } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { OperatorUsersController } from './operator-users.controller';
import { InstanceOperatorGuard } from '../common/guards/instance-operator.guard';
import { AuthModule } from '../auth/auth.module';

/**
 * InstanceOperatorGuard is listed here (it is not @Global) because
 * OperatorUsersController applies it at class level.
 */
@Module({
  imports: [forwardRef(() => AuthModule)],
  controllers: [UsersController, OperatorUsersController],
  providers: [UsersService, InstanceOperatorGuard],
  exports: [UsersService],
})
export class UsersModule {}
