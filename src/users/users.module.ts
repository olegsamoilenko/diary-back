import { PushNotificationsModule } from '../push-notifications/push-notifications.module';
import { forwardRef, Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UserSettingsService } from './user-settings.service';
import { UsersController } from './users.controller';
import { UserSettingsController } from './user-settings.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from './entities/user.entity';
import { UniqueId } from './entities/unique-id.entity';
import { AuthModule } from 'src/auth/auth.module';
import { PaymentsModule } from 'src/payments/payments.module';
import { TokensModule } from 'src/tokens/tokens.module';
import { PlansModule } from 'src/plans/plans.module';
import { SaltModule } from 'src/salt/salt.module';
import { EmailsModule } from 'src/emails/emails.module';
import { UserSettings } from './entities/user-settings.entity';
import { CodeCoreService } from 'src/code-core/code-core.service';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { AiModule } from 'src/ai/ai.module';
import { GeoAccessModule } from 'src/common/geo-access/geo-access.module';
import { UserStatisticsModule } from 'src/user-statistics/user-statistics.module';
import { ForumModule } from 'src/forum/forum.module';
import { SystemUsersController } from './system-users.controller';
import { SystemUsersService } from './system-users.service';
import { ForumPublicProfile } from '../forum/entities/forum-public-profile.entity';
import { SubscriptionsModule } from 'src/subscriptions/subscriptions.module';
import { CreditsModule } from 'src/credits/credits.module';
import { AdminUserProfileController } from './admin-user-profile.controller';
import { AdminUserProfileService } from './admin-user-profile.service';
import { JournalNotificationsService } from './journal-notifications.service';

@Module({
  imports: [
    PushNotificationsModule,
    TypeOrmModule.forFeature([User]),
    TypeOrmModule.forFeature([UserSettings]),
    TypeOrmModule.forFeature([UniqueId]),
    TypeOrmModule.forFeature([ForumPublicProfile]),
    forwardRef(() => AuthModule),
    PaymentsModule,
    TokensModule,
    forwardRef(() => PlansModule),
    SaltModule,
    EmailsModule,
    NotificationsModule,
    AiModule,
    GeoAccessModule,
    UserStatisticsModule,
    forwardRef(() => ForumModule),
    forwardRef(() => SubscriptionsModule),
    CreditsModule,
  ],
  providers: [
    UsersService,
    JournalNotificationsService,
    CodeCoreService,
    UserSettingsService,
    SystemUsersService,
    AdminUserProfileService,
  ],
  controllers: [
    UsersController,
    UserSettingsController,
    SystemUsersController,
    AdminUserProfileController,
  ],
  exports: [UsersService, UserSettingsService],
})
export class UsersModule {}
