import {
  forwardRef,
  MiddlewareConsumer,
  Module,
  NestModule,
} from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { TestModule } from './test/test.module';
import { AiModule } from 'src/ai/ai.module';
import { SeedsModule } from 'src/seeds/seeds.module';
import { PlansModule } from 'src/plans/plans.module';
import { TokensModule } from 'src/tokens/tokens.module';
import { PaymentsModule } from 'src/payments/payments.module';
import { FilesModule } from 'src/files/files.module';
import { SmsModule } from 'src/sms/sms.module';
import { SaltModule } from 'src/salt/salt.module';
import { KmsModule } from 'src/kms/kms.module';
import { AdminsModule } from 'src/admins/admins.module';
import { RedisModule } from 'src/redis/redis.module';
import { ThrottlerModule, seconds } from '@nestjs/throttler';
import { InactivityCleanupModule } from 'src/inactivity-cleanup/inactivity-cleanup.module';
import { IapModule } from 'src/iap/iap.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { ClientMetaMiddleware } from 'src/common/middleware/client-meta.middleware';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { CustomThrottlerGuard } from 'src/common/guards/custom-throttler.guard';
import { SupportModule } from 'src/support/support.module';
import { HealthModule } from 'src/health/health.module';
import { UserStatisticsModule } from './user-statistics/user-statistics.module';
import { LogsModule } from 'src/logs/logs.module';
import { DiaryStatisticsModule } from './diary-statistics/diary-statistics.module';
import { FinanceStatisticsModule } from './finance-statistics/finance-statistics.module';
import { ServerHttpLoggerMiddleware } from './common/middleware/server-http-logger.middleware';
import { GoalsStatisticsModule } from 'src/goals-statistics/goals-statistics.module';
import { PlannerStatisticsModule } from './planner-statistics/planner-statistics.module';
import { LoggerMiddleware } from './common/middleware/logger.middleware';
import { UserMonitoringModule } from './user-monitoring/user-monitoring.module';
import { ForumModule } from './forum/forum.module';
import { PushNotificationsModule } from './push-notifications/push-notifications.module';
import { ScheduleModule } from '@nestjs/schedule';
import { ForumTranslationsModule } from './forum-translations/forum-translations.module';
import { ForumModerationModule } from './forum-moderation/forum-moderation.module';
import { ForumAccessModule } from './forum-access/forum-access.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { AiErrorReporterModule } from './ai-errors/ai-error-reporter.module';
import { CaptureErrorFilter } from './common/filters/capture-error.filter';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    AiErrorReporterModule,
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_DATABASE,
      ssl: process.env.NODE_ENV !== 'development',
      extra:
        process.env.NODE_ENV === 'development'
          ? {}
          : {
              ssl: {
                rejectUnauthorized: false,
              },
            },
      autoLoadEntities: true,
      synchronize: true,
    }),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: seconds(600), limit: 600 }],
    }),
    AuthModule,
    UsersModule,
    AiModule,
    SeedsModule,
    PlansModule,
    TokensModule,
    PaymentsModule,
    FilesModule,
    TestModule,
    SmsModule,
    SaltModule,
    KmsModule,
    AdminsModule,
    RedisModule,
    InactivityCleanupModule,
    IapModule,
    NotificationsModule,
    SupportModule,
    HealthModule,
    UserStatisticsModule,
    LogsModule,
    DiaryStatisticsModule,
    FinanceStatisticsModule,
    GoalsStatisticsModule,
    PlannerStatisticsModule,
    UserMonitoringModule,
    ForumModule,
    PushNotificationsModule,
    ForumTranslationsModule,
    ForumModerationModule,
    ForumAccessModule,
    SubscriptionsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    ServerHttpLoggerMiddleware,
    { provide: APP_FILTER, useClass: CaptureErrorFilter },
    { provide: APP_GUARD, useClass: CustomThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ClientMetaMiddleware).forRoutes('*');
    consumer.apply(ServerHttpLoggerMiddleware).forRoutes('*');
    if (process.env.NODE_ENV === 'development') {
      consumer.apply(LoggerMiddleware).forRoutes('*');
    }
  }
}
