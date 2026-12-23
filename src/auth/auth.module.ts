import { WebInvite } from './web-invite.entity';
import { WebInvitesController } from './web-invites';
import { forwardRef, Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { UsersModule } from '../users/users.module';
import { EmailsModule } from '../emails/emails.module';
import { SupportModule } from '../support/support.module';
import { JwtModule } from '@nestjs/jwt';
import { JwtStrategy } from './strategies/jwt.strategy';
import { AdminJwtStrategy } from './strategies/admin-jwt.strategies';
import { SmsModule } from 'src/sms/sms.module';
import { SaltModule } from 'src/salt/salt.module';
import { AdminAuthController } from './admin-auth.controller';
import { AdminAuthService } from './admin-auth.service';
import { AdminsModule } from '../admins/admins.module';
import { CodeCoreService } from 'src/code-core/code-core.service';
import { PlansModule } from 'src/plans/plans.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserSession } from './entities/user-session.entity';
import { JournalDeviceControl } from './entities/journal-device-control.entity';
import { SessionsService } from './sessions.service';
import { ForumTranslationsModule } from '../forum-translations/forum-translations.module';
import { WebForumTopicsController } from './web-forum-topics.controller';
import { WebForumProfileController } from './web-forum-profile.controller';
import { WebMediaController, WebMediaGuard } from './web-media.controller';
import { WebSettingsGateway } from './web-settings.gateway';
import { SessionsController } from './sessions.controller';
import { TabletLinkController } from './tablet-link.controller';
import { JournalDevicesController } from './journal-devices.controller';
import {
  WebLinkAuthController,
  WebLinkInternalGuard,
} from './web-link.controller';
import { AiModule } from 'src/ai/ai.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

import { ForumModule } from '../forum/forum.module';

@Module({
  imports: [
    ForumTranslationsModule,
    forwardRef(() => ForumModule),
    JwtModule.registerAsync({
      useFactory: () => {
        const jwtSecret = process.env.JWT_SECRET;
        if (!jwtSecret) {
          throw new Error('JWT_SECRET is not set');
        }

        return {
          secret: jwtSecret,
          signOptions: {
            expiresIn: process.env.JWT_ACCESS_TOKEN_TTL || '1h',
          },
        };
      },
    }),
    TypeOrmModule.forFeature([UserSession, JournalDeviceControl, WebInvite]),
    forwardRef(() => UsersModule),
    EmailsModule,
    SupportModule,
    SmsModule,
    SaltModule,
    AdminsModule,
    PlansModule,
    SubscriptionsModule,
    AiModule,
  ],
  providers: [
    AuthService,
    JwtStrategy,
    AdminJwtStrategy,
    AdminAuthService,
    CodeCoreService,
    SessionsService,
    WebLinkInternalGuard,
    WebSettingsGateway,
    WebMediaGuard,
  ],
  controllers: [
    AuthController,
    AdminAuthController,
    SessionsController,
    WebLinkAuthController,
    WebInvitesController,
    WebMediaController,
    WebForumProfileController,
    WebForumTopicsController,
    TabletLinkController,
    JournalDevicesController,
  ],
  exports: [AuthService, AdminAuthService, SessionsService],
})
export class AuthModule {}
