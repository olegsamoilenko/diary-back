import { validateCheckinSettings } from './types/checkin-settings';
import { parseFeedDisplay } from './types/feed-display';
import { assertPurchaseToken } from '../common/utils/assert-purchase-token';
import { validateThemeSelection } from './types/theme-selection';
import { pickEditableUserSettings } from './types/editable-user-settings';
import { deviceOverview, recordDeviceOpen } from './device-usage';
import { getAdminUserOverview } from './admin-user-overview';
import { getAdminUserGrowth } from './admin-user-growth';
import { validateMetricTracking } from './types/metric-tracking';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { User } from './entities/user.entity';
import { UniqueId } from './entities/unique-id.entity';
import { EntityManager, Repository, In, IsNull } from 'typeorm';
import nacl from 'tweetnacl';
import { UserSession } from '../auth/entities/user-session.entity';
import { control, requireJournalRole } from '../auth/journal-device-access';
import { AuthService } from 'src/auth/auth.service';
import { throwError } from '../common/utils';
import { HttpStatus } from 'src/common/utils/http-status';
import * as bcrypt from 'bcryptjs';
import { PaymentsService } from 'src/payments/payments.service';
import { TokensService } from 'src/tokens/tokens.service';
import { PlansService } from 'src/plans/plans.service';
import { SaltService } from 'src/salt/salt.service';
import { generateHash } from 'src/common/utils/generateHash';
import { ChangeUserAuthDataDto } from './dto/change-user-auth-data.dto';
import { emailChangeSubject } from '../common/translations';
import { merge, Subject } from 'rxjs';
import { EmailsService } from 'src/emails/emails.service';
import { UserSettings } from './entities/user-settings.entity';
import { DEFAULT_SHORT_AI_REFLECTION_ENABLED } from './types/settings';
import {
  AcquisitionMetaJson,
  AiModel,
  Lang,
  SortBy,
  Theme,
  HasPlan,
  Role,
  DiaryTabVariant,
  CalendarIconFutureRange,
  compatibleAiModelPreference,
} from './types';
import { sleep } from 'src/common/utils/crypto';
import { CodeCoreService } from 'src/code-core/code-core.service';
import { Platform } from '../common/types/platform';
import { ReleaseNotificationsService } from 'src/notifications/release-notifications.service';
import { CommonNotificationsService } from 'src/notifications/common-notifications.service';
import { Plan } from 'src/plans/entities/plan.entity';
import { SessionsService } from 'src/auth/sessions.service';
import { AiPreferencesService } from 'src/ai/ai-preferences.service';
import { UserAiPreferences } from 'src/ai/entities/user-ai-preferences.entity';
import type { AiPrefsPayload } from '../ai/types';
import { DialogsStat } from 'src/diary-statistics/entities/dialogs-stat.entity';
import { EntriesStat } from 'src/diary-statistics/entities/entries-stat.entity';
import { CheckinsStat } from 'src/diary-statistics/entities/checkins-stat.entity';
import { CheckinDialogsStat } from 'src/diary-statistics/entities/checkin-dialogs-stat.entity';
import { CreatePlanDto } from '../plans/dto';
import { BasePlanIds, PlanStatus, SubscriptionIds } from '../plans/types';
import { SUBSCRIPTION_PLAN_CATALOG } from '../subscriptions/subscription-catalog';
import { SubscriptionBasePlanId } from '../subscriptions/types';
import { UserStatisticsService } from 'src/user-statistics/user-statistics.service';
import dayjs from 'dayjs';
import { ForumTopicReadStatesService } from '../forum/services/forum-topic-read-states.service';
import { SubscriptionsService } from 'src/subscriptions/subscriptions.service';
import { UserPlanState } from 'src/subscriptions/entities/user-plan-state.entity';
import { MomentCreationStat } from '../diary-statistics/entities/moment-creation-stat.entity';
import { PlannerCreationStat } from '../planner-statistics/entities/planner-creation-stat.entity';
import { GoalsStat } from '../goals-statistics/entities/goals-stat.entity';
import { CreditWalletService } from '../credits/credit-wallet.service';
import {
  ADMIN_TIMEZONE,
  adminPrivateFields,
  filterRegistrations,
  positiveInteger,
  publicAdminData,
  registrationRange,
  RegistrationRange,
  lastJourneyEventsSql,
  type JourneyProgress,
  type JourneyLog,
} from './admin-user-statistics';
import {
  groupReturningUserActions,
  ReturningUserActivityRow,
  returningUserOpens,
  returningUsersForDaySql,
  validateReturningUsersRange,
} from './admin-returning-users';
import {
  PLANNER_TYPES,
  PlannerType,
} from '../planner-statistics/planner-statistics.dto';

export type SendDeleteCodeResult =
  | { status: 'SENT' }
  | { status: 'COOLDOWN'; retryAfterSec: number };

export type VerifyDeleteCodeResult =
  | { status: 'OK' }
  | { status: 'INVALID_CODE' }
  | { status: 'EXPIRED_CODE' }
  | { status: 'ATTEMPTS_EXCEEDED' }
  | { status: 'RATE_LIMITED' };

type UserWithStats = User & {
  dialogsStatsCount: number;
  entriesStatsCount: number;
  momentsStatsCount: number;
  checkinsStatsCount: number;
  checkinDialogsStatsCount: number;
  plan: Plan | null;
};

type UserWithSubscriptionState = User & {
  subscriptionState?: UserPlanState | null;
};

@Injectable()
export class UsersService {
  private readonly settingsChanges = new Subject<number>();
  readonly accountDeleted = new Subject<{
    userId: number;
    deviceId?: string;
  }>();
  get credentialsChanged() {
    return this.sessionsService.credentialsChanged.asObservable();
  }
  get deviceDisconnected() {
    return this.sessionsService.deviceDisconnected.asObservable();
  }
  readonly journalChanged = new Subject<number | null>();
  get journalDevicesChanged() {
    return this.sessionsService.journalDevicesChanged.asObservable();
  }
  get settingsChanged() {
    return merge(
      this.settingsChanges,
      this.aiPreferencesService.settingsChanged,
    );
  }

  async getLiveAccountSettings(userId: number, knownAiVersion: number) {
    const [settings, prefs] = await Promise.all([
      this.getUserSettings(userId),
      this.aiPreferencesService.getForUser(userId),
    ]);
    return {
      ...settings,
      ...(prefs.rowVersion !== knownAiVersion ? { aiPreferences: prefs } : {}),
    };
  }
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    @InjectRepository(UserSettings)
    private usersSettingsRepository: Repository<UserSettings>,
    @InjectRepository(UniqueId)
    private uniqueIdRepository: Repository<UniqueId>,
    @Inject(forwardRef(() => AuthService))
    private readonly authService: AuthService,
    private readonly paymentsService: PaymentsService,
    private readonly tokensService: TokensService,
    @Inject(forwardRef(() => PlansService))
    private readonly plansService: PlansService,
    private readonly saltService: SaltService,
    private readonly emailsService: EmailsService,
    private readonly codeCore: CodeCoreService,
    private readonly releaseNotificationsService: ReleaseNotificationsService,
    private readonly commonNotificationsService: CommonNotificationsService,
    private readonly sessionsService: SessionsService,
    private readonly aiPreferencesService: AiPreferencesService,
    private readonly userStatisticsService: UserStatisticsService,
    private readonly forumTopicReadStatesService: ForumTopicReadStatesService,
    @Optional()
    @Inject(forwardRef(() => SubscriptionsService))
    private readonly subscriptionsService?: SubscriptionsService,
    @Optional()
    private readonly creditWalletService?: CreditWalletService,
  ) {}

  /** A new anonymous profile is not a new device. All registry writers share this lock. */
  private async claimFirstDeviceInstall(
    uniqueId: string | null,
    transactionManager?: EntityManager,
  ): Promise<boolean> {
    if (typeof uniqueId !== 'string' || !uniqueId.trim()) return false;
    const claim = async (manager: EntityManager) => {
      // Transaction-scoped PostgreSQL lock also covers simultaneous first requests.
      // No registry cleanup on logout/account deletion: eligibility belongs to the device.
      await manager.query(
        'SELECT pg_advisory_xact_lock(728491, hashtext($1))',
        [uniqueId],
      );
      const registry = manager.getRepository(UniqueId);
      if (await registry.findOne({ where: { uniqueId } })) return false;
      await registry.save(registry.create({ uniqueId }));
      return true;
    };
    return transactionManager
      ? claim(transactionManager)
      : this.uniqueIdRepository.manager.transaction(claim);
  }

  async createUserByUUID(
    uuid: string,
    lang: Lang,
    theme: Theme,
    aiModel: AiModel,
    platform: Platform,
    regionCode: string,
    devicePubKey: string,
    deviceId: string | null,
    appVersion: string,
    appBuild: number,
    locale: string,
    timezone: string,
    firstDayOfWeek: number,
    model: string,
    osVersion: string,
    osBuildId: string,
    uniqueId: string | null,
    acquisitionSource: string | null,
    acquisitionMetaJson: AcquisitionMetaJson | null | undefined,
    planData?: CreatePlanDto,
    userAgent?: string | null,
    ip?: string | null,
    creationProof?: { ts: number; signature: string },
    name?: string,
  ): Promise<{
    accessToken: string;
    user: User | null;
  }> {
    this.assertDevicePubKey(devicePubKey);
    if (name !== undefined && (typeof name !== 'string' || name.length > 255))
      throw new BadRequestException('INVALID_NAME');

    return this.usersRepository.manager.transaction(async (manager) => {
      // A request UUID serializes retries even without a usable device unique ID.
      await manager.query(
        'SELECT pg_advisory_xact_lock(728492, hashtext($1))',
        [uuid],
      );
      const users = manager.getRepository(User);
      const settingsRepository = manager.getRepository(UserSettings);
      const existing = await users.findOne({
        where: { uuid },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        if (
          !creationProof ||
          !deviceId ||
          existing.isRegistered ||
          existing.isSystem ||
          existing.email ||
          existing.emailVerified ||
          existing.password ||
          existing.phone ||
          existing.oauthProvider ||
          existing.oauthProviderId
        ) {
          throw new ConflictException('ANONYMOUS_CREATION_ALREADY_EXISTS');
        }
        const session = await manager.getRepository(UserSession).findOne({
          where: { userId: existing.id, deviceId },
        });
        this.verifyAnonymousCreationProof(
          uuid,
          deviceId,
          session?.devicePubKey,
          creationProof,
        );
        if (session?.devicePubKey !== devicePubKey)
          throw new UnauthorizedException('INVALID_DEVICE_SIGNATURE');
        return this.authService.loginByUUID(
          uuid,
          devicePubKey,
          !existing.usesWithoutSubscription,
          deviceId,
          userAgent,
          ip,
          manager,
        );
      }
      if (creationProof)
        this.verifyAnonymousCreationProof(
          uuid,
          deviceId,
          devicePubKey,
          creationProof,
        );
      const isFirstInstall = await this.claimFirstDeviceInstall(
        uniqueId,
        manager,
      );

      const saltValue = this.saltService.generateSalt();

      const hash = generateHash(uuid, saltValue);

      if (!hash || !saltValue) {
        throwError(
          HttpStatus.BAD_REQUEST,
          'Error generating hash and salt',
          'Something went wrong while generating hash and salt.',
          'ERROR_GENERATING_HASH',
        );
      }

      const user = users.create({
        uuid,
        hash,
        ...(name?.trim() ? { name: name.trim() } : {}),
        usesWithoutSubscription: !isFirstInstall,
        regionCode: regionCode?.trim().toUpperCase() || '',
        acquisitionSource,
        acquisitionMetaJson: acquisitionMetaJson ?? {},
      });
      const savedUser = await users.save(user);

      await this.forumTopicReadStatesService.markAllExistingTopicsAsReadForNewUser(
        savedUser.id,
        manager,
      );

      await this.saltService.saveSalt(savedUser.id, saltValue, manager);

      const settings = settingsRepository.create({
        lang,
        theme,
        aiModel: compatibleAiModelPreference(aiModel),
        user: savedUser,
        platform,
        appVersion,
        appBuild,
        locale,
        timezone,
        firstDayOfWeek,
        model,
        osVersion,
        osBuildId,
        uniqueId,
        shortAiReflectionEnabled: DEFAULT_SHORT_AI_REFLECTION_ENABLED,
        aiAnalysisEnabledByDefault: true,
        checkinAiAnalysisEnabledByDefault: false,
        calendarShowEventIcons: true,
        calendarShowGoalIcons: true,
        calendarShowMood: true,
        calendarShowEventIconsPast: false,
        calendarShowGoalIconsPast: false,
        calendarEventIconsFutureRange: CalendarIconFutureRange.ALL,
        calendarGoalIconsFutureRange: CalendarIconFutureRange.ALL,
        diaryTabEnabled: false,
        diaryTabVariant: DiaryTabVariant.CALENDAR_ONLY,
      });

      const aiPreferences = await this.aiPreferencesService.ensureDefaults(
        savedUser.id,
        manager,
      );

      if (isFirstInstall && planData) {
        // planData presence keeps old clients on the legacy bootstrap path.
        // Its contents are untrusted: only IAP may ingest store entitlements.
        const trial = SUBSCRIPTION_PLAN_CATALOG[SubscriptionBasePlanId.START];
        const startTime = new Date();
        await this.plansService.subscribePlan(
          savedUser.id,
          {
            subscriptionId: SubscriptionIds.NEMORY,
            basePlanId: BasePlanIds.START,
            planStatus: PlanStatus.ACTIVE,
            startTime,
            expiryTime: new Date(
              startTime.getTime() +
                (trial.durationDays ?? 7) * 24 * 60 * 60 * 1000,
            ),
            autoRenewEnabled: false,
            price: 0,
            lastOrderId: null,
            platform,
            regionCode: savedUser.regionCode,
          },
          manager,
        );
      }

      savedUser.settings = await settingsRepository.save(settings);
      savedUser.aiPreferences = aiPreferences;

      await users.save(savedUser);

      return await this.authService.loginByUUID(
        uuid,
        devicePubKey,
        isFirstInstall,
        deviceId ?? undefined,
        userAgent,
        ip,
        manager,
      );
    });
  }

  private verifyAnonymousCreationProof(
    uuid: string,
    deviceId: string | null,
    publicKey: string | null | undefined,
    proof: { ts: number; signature: string },
  ) {
    let valid = false;
    try {
      if (
        deviceId &&
        publicKey &&
        Number.isFinite(proof.ts) &&
        Math.abs(Date.now() - proof.ts) <= 120_000
      ) {
        const message = {
          purpose: 'create-anonymous-user',
          uuid,
          deviceId,
          ts: proof.ts,
        };
        valid = nacl.sign.detached.verify(
          Buffer.from(JSON.stringify(message)),
          Buffer.from(proof.signature, 'base64'),
          Buffer.from(publicKey, 'base64'),
        );
      }
    } catch {
      /* Malformed signatures are authentication failures. */
    }
    if (!valid) throw new UnauthorizedException('INVALID_DEVICE_SIGNATURE');
  }

  async syncUser(
    purchaseToken: string,
    devicePubKey: string,
    deviceId: string | null,
    appVersion: string,
    appBuild: number,
    platform: Platform,
    model: string,
    osVersion: string,
    osBuildId: string,
    uniqueId: string | null,
    userAgent?: string | null,
    ip?: string | null,
  ): Promise<{
    accessToken: string;
    user: User | null;
  }> {
    this.assertDevicePubKey(devicePubKey);

    assertPurchaseToken(purchaseToken);
    const isFirstInstall: boolean = false;

    await this.claimFirstDeviceInstall(uniqueId);

    const storeSubscription =
      await this.subscriptionsService?.findStoreSubscriptionOwnerByPurchaseToken(
        purchaseToken,
      );
    const plan = storeSubscription?.userId
      ? null
      : await this.plansService.findExistingPlanForIap(purchaseToken);

    if (!storeSubscription?.userId && !plan) {
      throwError(
        HttpStatus.NOT_FOUND,
        'Plan not found',
        "'Plan not found",
        'PLAN_NOT_FOUND',
      );
    }

    const ownerUserId = storeSubscription?.userId ?? plan!.user.id;
    const user = await this.findById(ownerUserId);

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User not found',
        'USER_NOT_FOUND',
      );
    }

    const settings = await this.usersSettingsRepository.findOne({
      where: {
        user: { id: user.id },
      },
    });

    if (settings) {
      await this.usersSettingsRepository.update(settings.id, {
        appVersion,
        appBuild,
        platform,
        model,
        osVersion,
        osBuildId,
        uniqueId,
      });
    }

    return await this.authService.loginByUUID(
      user.uuid,
      devicePubKey,
      isFirstInstall,
      deviceId ?? undefined,
      userAgent,
      ip,
    );
  }

  private assertDevicePubKey(pub: unknown) {
    if (typeof pub !== 'string' || pub.length < 10) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Invalid device public key',
        'Invalid device key.',
        'INVALID_DEVICE_PUBKEY',
      );
    }

    const buf = Buffer.from(pub, 'base64');

    if (buf.length !== 32) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Invalid device public key length',
        'Invalid device key.',
        'INVALID_DEVICE_PUBKEY_LEN',
      );
    }
  }

  async me(
    uuid: string,
    hash: string,
  ): Promise<{
    user: User | null;
    plan: Plan | null;
    settings: UserSettings | null;
    aiPreferences: AiPrefsPayload | null;
  }> {
    const user = await this.usersRepository.findOne({
      where: { uuid },
    });

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User with this UUID does not exist.',
        'USER_NOT_FOUND',
      );
    }

    const salt = await this.saltService.getSaltByUserId(user.id);
    const hashToCompare = generateHash(uuid, salt!.value);

    if (hash !== hashToCompare) {
      throwError(
        HttpStatus.UNAUTHORIZED,
        'Invalid hash',
        'The provided hash is invalid.',
        'INVALID_HASH',
      );
    }

    const { plan } = await this.plansService.getActualByUserId(user.id);

    const settings = await this.getUserSettings(user.id);

    const aiPreferences = await this.aiPreferencesService.getForUser(user.id);

    // Piggyback startup activity on the authenticated identity request. Keep
    // the existing daily statistics path and legacy PATCH contract intact.
    try {
      const lastActiveAt = new Date();
      await this.userStatisticsService.ensureUserActivityStat(
        user.id,
        lastActiveAt,
      );
      await this.usersRepository.update(user.id, { lastActiveAt });
      user.lastActiveAt = lastActiveAt;
    } catch (error) {
      // Auxiliary activity persistence must not turn a valid login into failure.
      Logger.error(
        'Failed to record startup activity',
        error instanceof Error ? error.stack : undefined,
        UsersService.name,
      );
    }

    return {
      user,
      plan,
      settings,
      aiPreferences,
    };
  }

  async getOneBy(userId: number | null, email?: string, uuid?: string) {
    if (userId) {
      const user = await this.findById(userId, [
        'settings',
        'sessions',
        'dialogsStats',
        'entriesStats',
        'checkinsStats',
        'checkinDialogsStats',
        'supportMessages',
        'tokenUsageHistory',
        'payments',
        'aiModelAnswerReview',
        'positiveNegativeAiModelAnswers',
      ]);

      if (!user) return null;

      const plan = await this.plansService.getActualByUserId(user.id);

      return {
        ...user,
        ...plan,
      };
    }

    if (email) {
      const user = await this.findByEmail(email, [
        'settings',
        'sessions',
        'dialogsStats',
        'entriesStats',
        'checkinsStats',
        'checkinDialogsStats',
        'supportMessages',
        'tokenUsageHistory',
        'payments',
        'aiModelAnswerReview',
        'positiveNegativeAiModelAnswers',
      ]);

      if (!user) return null;

      const plan = await this.plansService.getActualByUserId(user.id);

      return {
        ...user,
        ...plan,
      };
    }

    if (uuid) {
      const user = await this.findByUUID(uuid, [
        'settings',
        'sessions',
        'dialogsStats',
        'entriesStats',
        'checkinsStats',
        'checkinDialogsStats',
        'supportMessages',
        'tokenUsageHistory',
        'payments',
        'aiModelAnswerReview',
        'positiveNegativeAiModelAnswers',
      ]);

      if (!user) return null;

      const plan = await this.plansService.getActualByUserId(user.id);

      return {
        ...user,
        ...plan,
      };
    }

    return null;
  }

  async getUsersWithStats(params: {
    page?: number;
    limit?: number;
    sortBy?: SortBy;
    hasPlan?: HasPlan;
    registrationRange?: RegistrationRange;
    compact?: boolean;
    detailUserId?: number;
    userIds?: number[];
  }) {
    const { page = 1, limit = 50, sortBy = 'entry', hasPlan = 'All' } = params;

    const safeLimit = Math.max(limit ?? 50, 1);
    const safePage = Math.max(page ?? 1, 1);

    if (params.userIds?.length === 0)
      return {
        users: [],
        total: 0,
        page: safePage,
        pageCount: 1,
        limit: safeLimit,
      };

    const baseQb = this.usersRepository.createQueryBuilder('u');
    if (params.userIds)
      baseQb.andWhere('u.id IN (:...selectedUserIds)', {
        selectedUserIds: params.userIds,
      });
    if (params.compact) {
      const columns = params.detailUserId
        ? this.usersRepository.metadata.columns
            .map((column) => column.propertyName)
            .filter((name) => !adminPrivateFields.has(name))
        : [
            'id',
            'uuid',
            'name',
            'email',
            'regionCode',
            'createdAt',
            'lastActiveAt',
            'usesWithoutSubscription',
            'acquisitionSource',
            'acquisitionMetaJson',
          ];
      baseQb.select(columns.map((name) => `u.${name}`));
      if (params.detailUserId) {
        baseQb.andWhere('u.id = :detailUserId', {
          detailUserId: params.detailUserId,
        });
        baseQb.leftJoinAndSelect('u.settings', 's');
      } else if (params.registrationRange) {
        baseQb
          .leftJoin('u.settings', 'cohortSettings')
          .addSelect('cohortSettings.onboardingVariant');
      }
      baseQb.loadRelationCountAndMap('u.goalsStatsCount', 'u.goalsStats');
    } else {
      baseQb
        .leftJoinAndSelect('u.settings', 's')
        .leftJoinAndSelect('u.payments', 'p')
        .leftJoinAndSelect('u.goalsStats', 'g');
    }
    if (params.registrationRange)
      filterRegistrations(baseQb, params.registrationRange);
    baseQb
      .leftJoinAndMapOne(
        'u.subscriptionState',
        UserPlanState,
        'ups',
        'ups.userId = u.id',
      )
      .leftJoinAndSelect('u.plans', 'ap', 'ap.actual = true');

    if (hasPlan === true) {
      baseQb.andWhere(
        `
        (
          (
            ups.id IS NOT NULL
            AND ups.basePlanId IS NOT NULL
            AND (ups.useWithoutSubscription = false OR ups.useWithoutSubscription IS NULL)
          )
          OR (
            ups.id IS NULL
            AND ap.id IS NOT NULL
          )
        )
      `,
      );
    } else if (hasPlan === false) {
      baseQb.andWhere(
        `
        (
          (
            ups.id IS NULL
            AND ap.id IS NULL
          )
          OR (
            ups.id IS NOT NULL
            AND (
              ups.basePlanId IS NULL
              OR ups.useWithoutSubscription = true
            )
          )
        )
      `,
      );
    }

    if (sortBy === 'lastActiveAt') {
      baseQb
        .andWhere('u.lastActiveAt IS NOT NULL')
        .andWhere('DATE(u.lastActiveAt) <> DATE(u.createdAt)');
    }

    baseQb
      .addSelect((sq) => {
        return sq
          .select('COUNT(1)', 'cnt')
          .from(DialogsStat, 'ds')
          .where('ds.userId = u.id');
      }, 'dialogs_stats_count')
      .addSelect((sq) => {
        return sq
          .select('COUNT(1)', 'cnt')
          .from(EntriesStat, 'es')
          .where('es.userId = u.id');
      }, 'entries_stats_count')
      .addSelect((sq) => {
        return sq
          .select('COUNT(1)', 'cnt')
          .from(MomentCreationStat, 'ms')
          .where('ms.userId = u.id');
      }, 'moments_stats_count')
      .addSelect((sq) => {
        return sq
          .select('COUNT(1)', 'cnt')
          .from(CheckinsStat, 'cs')
          .where('cs.userId = u.id');
      }, 'checkins_stats_count')
      .addSelect((sq) => {
        return sq
          .select('COUNT(1)', 'cnt')
          .from(CheckinDialogsStat, 'cds')
          .where('cds.userId = u.id');
      }, 'checkin_dialogs_stats_count');

    if (params.compact) {
      for (const [entity, alias] of [
        [EntriesStat, 'entries_analysis'],
        [CheckinsStat, 'checkins_analysis'],
      ] as const) {
        baseQb.addSelect(
          (sq) =>
            sq
              .select(
                `json_build_object(
              'withAnalysis', COUNT(*) FILTER (WHERE s.hasAiAnalysis IS TRUE),
              'withoutAnalysis', COUNT(*) FILTER (WHERE s.hasAiAnalysis IS FALSE),
              'unknown', COUNT(*) FILTER (WHERE s.hasAiAnalysis IS NULL)
            )`,
              )
              .from(entity, 's')
              .where('s.userId = u.id'),
          alias,
        );
      }
    }

    const sortSpec: { expr: string; needsNullsLast?: boolean } =
      sortBy === 'createdAt'
        ? { expr: 'u.createdAt' }
        : sortBy === 'lastActiveAt'
          ? { expr: 'u.lastActiveAt', needsNullsLast: true }
          : sortBy === 'entry'
            ? { expr: 'entries_stats_count' }
            : { expr: 'dialogs_stats_count' };

    const listQb = baseQb.clone();
    if (sortSpec.needsNullsLast)
      listQb.orderBy(sortSpec.expr, 'DESC', 'NULLS LAST');
    else listQb.orderBy(sortSpec.expr, 'DESC');

    listQb
      .addOrderBy('u.id', 'DESC')
      .take(safeLimit)
      .skip((safePage - 1) * safeLimit);

    const { entities, raw } = await listQb.getRawAndEntities();

    const total = await baseQb.clone().select('u.id').distinct(true).getCount();

    // Aggregate only this page. Joining raw planner rows to payments/goals would
    // multiply counts. Null creation dates are saved-only branches/tombstones.
    const plannerRows = entities.length
      ? await this.usersRepository.manager
          .getRepository(PlannerCreationStat)
          .createQueryBuilder('pcs')
          .select('pcs.userId', 'userId')
          .addSelect('pcs.type', 'type')
          .addSelect('COUNT(pcs.createdAt)', 'count')
          .where('pcs.userId IN (:...userIds)', {
            userIds: entities.map((user) => user.id),
          })
          .groupBy('pcs.userId')
          .addGroupBy('pcs.type')
          .getRawMany<{
            userId: string | number;
            type: PlannerType;
            count: string;
          }>()
      : [];
    const plannerCountsByUserId = new Map<
      number,
      Partial<Record<PlannerType, number>>
    >();
    for (const row of plannerRows) {
      const userId = Number(row.userId);
      const counts = plannerCountsByUserId.get(userId) ?? {};
      counts[row.type] = Number(row.count);
      plannerCountsByUserId.set(userId, counts);
    }

    const countsByUserId = new Map<
      number,
      {
        d: number;
        e: number;
        moments: number;
        c: number;
        cd: number;
        entriesAnalysis?: {
          withAnalysis: number;
          withoutAnalysis: number;
          unknown: number;
        };
        checkinsAnalysis?: {
          withAnalysis: number;
          withoutAnalysis: number;
          unknown: number;
        };
      }
    >();

    const typedRaw = raw as Array<{
      u_id: number | string;
      dialogs_stats_count?: number | string | null;
      entries_stats_count?: number | string | null;
      moments_stats_count?: number | string | null;
      checkins_stats_count?: number | string | null;
      checkin_dialogs_stats_count?: number | string | null;
      entries_analysis?: {
        withAnalysis: number;
        withoutAnalysis: number;
        unknown: number;
      };
      checkins_analysis?: {
        withAnalysis: number;
        withoutAnalysis: number;
        unknown: number;
      };
    }>;

    for (const r of typedRaw) {
      const id = Number(r['u_id']);
      countsByUserId.set(id, {
        d: Number(r['dialogs_stats_count'] ?? 0),
        e: Number(r['entries_stats_count'] ?? 0),
        moments: Number(r['moments_stats_count'] ?? 0),
        c: Number(r['checkins_stats_count'] ?? 0),
        cd: Number(r['checkin_dialogs_stats_count'] ?? 0),
        entriesAnalysis: r.entries_analysis,
        checkinsAnalysis: r.checkins_analysis,
      });
    }

    const users = entities.map(
      (u: UserWithSubscriptionState & { plans?: Plan[] }) => {
        const c = countsByUserId.get(u.id) ?? {
          d: 0,
          e: 0,
          moments: 0,
          c: 0,
          cd: 0,
        };

        const subscriptionState = u.subscriptionState ?? null;
        const activePlan = subscriptionState
          ? this.mapSubscriptionStateToLegacyPlan(subscriptionState)
          : (u.plans?.[0] ?? null);

        return {
          ...u,
          dialogsStatsCount: c.d,
          entriesStatsCount: c.e,
          momentsStatsCount: c.moments,
          checkinsStatsCount: c.c,
          checkinDialogsStatsCount: c.cd,
          ...(params.compact
            ? {
                entriesAnalysis: c.entriesAnalysis,
                checkinsAnalysis: c.checkinsAnalysis,
              }
            : {}),
          plannerCreatedCounts: Object.fromEntries(
            PLANNER_TYPES.map((type) => [
              type,
              plannerCountsByUserId.get(u.id)?.[type] ?? 0,
            ]),
          ),
          plan: activePlan,
          plans: undefined,
          subscriptionState: undefined,
          usesWithoutSubscription:
            subscriptionState?.useWithoutSubscription ??
            u.usesWithoutSubscription,
          payments: u.payments,
        };
      },
    );

    return {
      users: params.compact ? publicAdminData(users) : users,
      total,
      page: safePage,
      pageCount: Math.max(1, Math.ceil(total / safeLimit)),
      limit: safeLimit,
    };
  }

  async recordAndroidOpen(
    userId: number,
    deviceId: string | undefined,
    info: { type?: unknown; model?: unknown },
  ) {
    if (!deviceId || deviceId.startsWith('web-')) return;
    const type =
      info?.type === 'phone' || info?.type === 'tablet' ? info.type : 'android';
    await recordDeviceOpen(
      this.usersRepository.manager,
      userId,
      deviceId,
      type,
      info?.model,
    );
  }

  async getAdminUserOverview() {
    const [overview, devices] = await Promise.all([
      getAdminUserOverview(this.usersRepository),
      deviceOverview(this.usersRepository.manager),
    ]);
    return { ...overview, devices };
  }

  getAdminUserGrowth(from: string, to: string, granularity: string) {
    return getAdminUserGrowth(this.usersRepository, from, to, granularity);
  }

  async getAdminReturningUsersDays(from: string, to: string) {
    validateReturningUsersRange(from, to);

    const days = await this.usersRepository.query<
      {
        date: string;
        count: number;
        legacy284Count: number;
        appStartCount: number;
      }[]
    >(
      `WITH ${returningUserOpens}, daily AS (
         SELECT day, COUNT(DISTINCT id)::int AS count,
                (COUNT(DISTINCT id) FILTER (WHERE name = 'request_success'))::int AS legacy,
                (COUNT(DISTINCT id) FILTER (WHERE name = 'app_start'))::int AS current_opens
         FROM opens GROUP BY day
       )
       SELECT to_char(d.day, 'YYYY-MM-DD') AS date, COALESCE(daily.count, 0) AS count,
              COALESCE(daily.legacy, 0) AS "legacy284Count",
              COALESCE(daily.current_opens, 0) AS "appStartCount"
       FROM generate_series($1::date::timestamp, $2::date::timestamp, interval '1 day') d(day)
       LEFT JOIN daily ON daily.day = d.day::date
       ORDER BY d.day DESC`,
      [from, to, ADMIN_TIMEZONE],
    );
    return { days, timezone: ADMIN_TIMEZONE };
  }

  async getAdminReturningUsersForDay(
    date: string,
    sort = 'visit',
    page?: string,
  ) {
    validateReturningUsersRange(date, date);
    if (sort !== 'visit' && sort !== 'events')
      throw new BadRequestException('Невідоме сортування.');

    const safePage = positiveInteger(page, 1);
    const limit = 50;
    const offset = (safePage - 1) * limit;
    if (!Number.isSafeInteger(offset))
      throw new BadRequestException('Завеликий номер сторінки.');

    const [{ total, totalVisits, hasUnidentifiedLegacyVisits, rows }] =
      await this.usersRepository.query<
        {
          total: number;
          totalVisits: number;
          hasUnidentifiedLegacyVisits: boolean;
          rows: ReturningUserActivityRow[];
        }[]
      >(returningUsersForDaySql(sort), [
        date,
        date,
        ADMIN_TIMEZONE,
        limit,
        offset,
      ]);
    const { users } = await this.getUsersWithStats({
      userIds: rows.map(({ id }) => id),
      compact: true,
      sortBy: 'createdAt',
      limit,
    });
    const summaries = new Map(users.map((user) => [user.id, user]));

    return {
      users: rows.flatMap((row) => {
        const summary = summaries.get(row.id);
        return summary
          ? [{ ...summary, ...groupReturningUserActions(row) }]
          : [];
      }),
      total,
      totalVisits,
      hasUnidentifiedLegacyVisits,
      page: safePage,
      pageCount: Math.max(1, Math.ceil(total / limit)),
      limit,
      timezone: ADMIN_TIMEZONE,
    };
  }

  async getAdminNewUsers(
    from: string,
    to: string,
    page?: string,
    limit?: string,
  ) {
    const safePage = positiveInteger(page, 1);
    const safeLimit = positiveInteger(limit, 200);
    if (!Number.isSafeInteger(safePage * safeLimit))
      throw new BadRequestException('Завеликий номер сторінки.');
    const result = await this.getUsersWithStats({
      registrationRange: registrationRange(from, to),
      page: safePage,
      limit: safeLimit,
      sortBy: 'createdAt',
      compact: true,
    });
    if (!result.users.length) return result;
    const latest = await this.usersRepository.query<
      (JourneyLog & { id: number; flow: keyof JourneyProgress })[]
    >(lastJourneyEventsSql, [result.users.map((user) => user.id)]);
    const byUser = new Map<number, JourneyProgress>();
    for (const { id, flow, ...event } of latest) {
      const progress = byUser.get(id) ?? {};
      progress[flow] = event;
      byUser.set(id, progress);
    }
    return {
      ...result,
      users: result.users.map(({ settings, ...user }) => ({
        ...user,
        journeyProgress: {
          onboardingVariant: settings?.onboardingVariant ?? null,
          ...byUser.get(user.id),
        },
      })),
    };
  }

  async getAdminUserDetails(id: string) {
    const result = await this.getUsersWithStats({
      detailUserId: positiveInteger(id, 1),
      page: 1,
      limit: 1,
      sortBy: 'createdAt',
      compact: true,
    });
    const user = result.users[0] as Record<string, unknown> | undefined;
    if (!user) return null;
    // Payment history is fetched only for an expanded user, separately from
    // other relations so their row counts cannot multiply one another.
    const history = await this.usersRepository.findOne({
      where: { id: positiveInteger(id, 1) },
      select: { id: true },
      relations: { payments: true },
      relationLoadStrategy: 'query',
    });
    const purchasedCredits = this.creditWalletService
      ? await this.creditWalletService.getSummary(positiveInteger(id, 1))
      : null;
    return publicAdminData({
      ...user,
      payments: history?.payments ?? [],
      purchasedCredits,
    });
  }

  async getAdminNewUsersDays(from: string, to: string) {
    const range = registrationRange(from, to);
    const qb = filterRegistrations(
      this.usersRepository.createQueryBuilder('u'),
      range,
    );
    const evidence = [
      EntriesStat,
      DialogsStat,
      CheckinsStat,
      CheckinDialogsStat,
      GoalsStat,
      PlannerCreationStat,
      MomentCreationStat,
    ]
      .map((entity, index) => {
        const alias = `e${index}`;
        const sq = qb
          .subQuery()
          .select('1')
          .from(entity, alias)
          .where(`${alias}.${entity === GoalsStat ? 'user' : 'userId'} = u.id`);
        if (entity === PlannerCreationStat)
          sq.andWhere(`${alias}.createdAt IS NOT NULL`);
        return `EXISTS ${sq.getQuery()}`;
      })
      .join(' OR ');
    const day = `TO_CHAR((u.createdAt AT TIME ZONE 'UTC') AT TIME ZONE :zone, 'YYYY-MM-DD')`;
    const rows = await qb
      .select(day, 'date')
      .addSelect('COUNT(*)', 'total')
      .addSelect(`SUM(CASE WHEN ${evidence} THEN 1 ELSE 0 END)`, 'withAction')
      .setParameter('zone', ADMIN_TIMEZONE)
      .groupBy(day)
      .orderBy(day, 'ASC')
      .getRawMany<{ date: string; total: string; withAction: string }>();
    const byDay = new Map(rows.map((row) => [row.date, row]));
    const days: {
      date: string;
      total: number;
      withAction: number;
      withoutAction: number;
    }[] = [];
    for (
      const date = new Date(`${from}T00:00:00Z`);
      date.toISOString().slice(0, 10) <= to;
      date.setUTCDate(date.getUTCDate() + 1)
    ) {
      const key = date.toISOString().slice(0, 10);
      const row = byDay.get(key);
      const total = Number(row?.total ?? 0);
      const withAction = Number(row?.withAction ?? 0);
      days.push({
        date: key,
        total,
        withAction,
        withoutAction: total - withAction,
      });
    }
    return { days, timezone: ADMIN_TIMEZONE };
  }

  async findByEmail(
    email: User['email'],
    relations: any[] = [],
  ): Promise<User | null> {
    if (!email) return null;
    return await this.usersRepository.findOne({
      where: { email },
      relations: relations,
    });
  }

  private mapSubscriptionStateToLegacyPlan(state: UserPlanState | null) {
    if (!state || state.basePlanId === null || state.useWithoutSubscription) {
      return null;
    }

    return {
      id: state.legacyPlanId ?? state.id,
      basePlanId: state.basePlanId,
      name: state.name,
      price: state.price,
      currency: state.currency,
      planStatus: state.accessStatus,
      billingStatus: state.billingStatus,
      accessStatus: state.accessStatus,
      startPayment: state.startTime,
      startTime: state.startTime,
      expiryTime: state.expiryTime,
      creditsLimit: state.creditsLimit,
      usedCredits: state.usedCredits,
      inputUsedCredits: state.inputUsedCredits,
      outputUsedCredits: state.outputUsedCredits,
      actual: true,
      useWithoutSubscription: state.useWithoutSubscription,
      currentStoreSubscriptionId: state.currentStoreSubscriptionId,
      legacyPlanId: state.legacyPlanId,
      metadata: state.metadata,
    };
  }

  async findByNewEmail(
    newEmail: string,
    relations: any[] = [],
  ): Promise<User | null> {
    if (!newEmail) return null;
    return await this.usersRepository.findOne({
      where: { newEmail },
      relations: relations,
    });
  }

  async findById(
    id: number,
    relations: any[] = [],
    sessionDeviceId?: string,
  ): Promise<User | null> {
    return await this.usersRepository.findOne({
      where: sessionDeviceId
        ? { id, sessions: { deviceId: sessionDeviceId } }
        : { id },
      relations,
    });
  }

  async findByRole(role: Role, relations: any[] = []): Promise<User | null> {
    return await this.usersRepository.findOne({
      where: { role },
      relations: relations,
    });
  }

  async findByUUID(
    uuid: string,
    relations: any[] = [],
    manager?: EntityManager,
  ): Promise<User | null> {
    return await (manager?.getRepository(User) ?? this.usersRepository).findOne(
      {
        where: { uuid },
        relations: relations,
      },
    );
  }

  async findByIdAndUUID(
    id: number,
    uuid: string,
    relations: any[] = [],
  ): Promise<User | null> {
    return await this.usersRepository.findOne({
      where: { id, uuid },
      relations: relations,
    });
  }

  async getUserSettings(
    userId: number,
    manager?: EntityManager,
  ): Promise<UserSettings | null> {
    const repository =
      manager?.getRepository(UserSettings) ?? this.usersSettingsRepository;
    const settings = await repository.findOne({
      where: { user: { id: userId } },
    });

    if (!settings) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User settings not found',
        'User settings not found',
        'USER_SETTINGS_NOT_FOUND',
      );
      return null;
    }

    const normalizedAiModel = compatibleAiModelPreference(settings.aiModel);
    if (settings.aiModel !== normalizedAiModel) {
      settings.aiModel = normalizedAiModel;
      await repository.save({
        id: settings.id,
        aiModel: normalizedAiModel,
      });
    }

    return settings;
  }

  async verifyUser(
    email: User['email'],
    password: string,
    hash?: string,
  ): Promise<User | null> {
    const user = await this.findByEmail(email);

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User not found',
        'USER_NOT_FOUND',
      );
    }

    if (hash !== user.hash) {
      throwError(
        HttpStatus.UNAUTHORIZED,
        'Invalid hash',
        'The provided hash is invalid.',
        'INVALID_HASH',
      );
    }

    const isPasswordValid = await bcrypt.compare(
      password,
      user.password as string,
    );

    if (!isPasswordValid) {
      throwError(
        HttpStatus.UNAUTHORIZED,
        'Invalid password',
        'Invalid password',
        'INVALID_PASSWORD',
      );
    }

    return user;
  }

  async changeUserAuthData(
    email: string,
    changeUserAuthDataDto: ChangeUserAuthDataDto,
    deviceId?: string,
  ) {
    const { password, hash, ...rest } = changeUserAuthDataDto;

    const user = await this.verifyUser(email, password, hash);
    const data: Pick<Partial<User>, 'password' | 'newEmail'> = {};

    if (rest.newPassword) {
      if (!deviceId)
        throw new UnauthorizedException('Refresh the current session');
      data.password = await bcrypt.hash(rest.newPassword, 10);
    }

    let status: 'COOLDOWN' | 'SENT' = 'SENT';
    let retryAfterSec: number | undefined = undefined;
    if (rest.newEmail) {
      const existingUser = await this.findByEmail(rest.newEmail);

      if (existingUser && existingUser.id !== user!.id) {
        throwError(
          HttpStatus.BAD_REQUEST,
          'User already exists',
          'USER_ALREADY_EXISTS',
          'USER_ALREADY_EXISTS',
        );
      }

      data.newEmail = rest.newEmail;

      const {
        status: st,
        code,
        retryAfterSec: ra,
      } = await this.codeCore.send('email_change', {
        email,
        destination: rest.newEmail,
      });

      if (st === 'COOLDOWN') {
        status = st;
        retryAfterSec = ra;

        return { user: null, status, retryAfterSec };
      }

      const lang = rest.lang || 'en';
      await this.emailsService.send(
        [rest.newEmail],
        lang === 'en' ? emailChangeSubject.en : emailChangeSubject.uk,
        lang === 'en' ? '/auth/email-change-en' : '/auth/email-change-uk',
        { code },
      );
    }

    if (data.password && deviceId) {
      await this.sessionsService.changePasswordAndRevokeOthers(
        user!,
        { ...data, password: data.password },
        deviceId,
      );
    } else {
      await this.usersRepository.update(user!.id, data);
    }
    const updatedUser = await this.usersRepository.findOne({
      where: { id: user!.id },
    });

    return { user: updatedUser, status, retryAfterSec };
  }

  // async changeUser(changeUserDto: ChangeUserDto) {
  //   const { uuid, hash, ...rest } = changeUserDto;
  //   const user = await this.findByUUID(uuid);
  //
  //   if (!user) {
  //     throwError(
  //       HttpStatus.NOT_FOUND,
  //       'User not found',
  //       'User with this UUID does not exist.',
  //       'USER_NOT_FOUND',
  //     );
  //   }
  //
  //   const salt = await this.saltService.getSaltByUserId(user.id);
  //   const hashToCompare = generateHash(uuid, salt!.value);
  //
  //   if (hash !== hashToCompare) {
  //     throwError(
  //       HttpStatus.UNAUTHORIZED,
  //       'Invalid hash',
  //       'The provided hash is invalid.',
  //       'INVALID_HASH',
  //     );
  //   }
  //   const data: Partial<User> = {};
  //
  //   if (rest.newName) {
  //     data.name = rest.newName;
  //   }
  //
  //   await this.usersRepository.update(user.id, data);
  //   return await this.usersRepository.findOne({
  //     where: { id: user.id },
  //   });
  // }

  // Recheck the guest condition in the write: email confirmation or Google
  // registration can race a request that previously read an anonymous profile.
  async updateRegistrationGuest(
    guest: User,
    data: Pick<
      Partial<User>,
      | 'email'
      | 'password'
      | 'oauthProvider'
      | 'oauthProviderId'
      | 'isRegistered'
      | 'isLogged'
      | 'emailVerified'
    >,
  ): Promise<User> {
    const result = await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set(data)
      .where('id = :id AND uuid = :uuid', { id: guest.id, uuid: guest.uuid })
      .andWhere('"isRegistered" = false AND "emailVerified" = false')
      .andWhere('"oauthProvider" IS NULL AND "oauthProviderId" IS NULL')
      .andWhere('email IS NOT DISTINCT FROM :email', { email: guest.email })
      .execute();
    if (result.affected !== 1) {
      throwError(
        HttpStatus.CONFLICT,
        'Registration state changed',
        'The profile changed. Please sign in or retry registration.',
        'REGISTRATION_ACCOUNT_ALREADY_REGISTERED',
      );
    }
    if (data.isRegistered || data.emailVerified)
      this.settingsChanges.next(guest.id);
    return (await this.findById(guest.id))!;
  }

  async changeProfileName(userId: number, base: string | null, name: string) {
    const result = await this.usersRepository.update(
      { id: userId, name: base ?? IsNull() },
      { name },
    );
    if (result.affected !== 1)
      throw new ConflictException('Profile name has changed');
    this.settingsChanges.next(userId);
  }

  async confirmChangedEmail(user: User) {
    if (!user.email || !user.newEmail)
      throw new BadRequestException('No pending email change');
    const result = await this.usersRepository.update(
      {
        id: user.id,
        email: user.email,
        newEmail: user.newEmail,
        password: user.password ?? IsNull(),
      },
      { email: user.newEmail, newEmail: null, emailVerified: true },
    );
    if (result.affected !== 1)
      throw new ConflictException('Email change is stale');
    this.settingsChanges.next(user.id);
    return {
      ...user,
      email: user.newEmail,
      newEmail: null,
      emailVerified: true,
    };
  }

  async update(
    uuid: string,
    updateUserDto: Partial<User> & { appVersion?: string; appBuild?: number },
  ): Promise<{ user: User }> {
    const { hash, appVersion, appBuild, ...rest } = updateUserDto;
    try {
      const user = await this.findByUUID(uuid);

      if (!user) {
        throwError(
          HttpStatus.NOT_FOUND,
          'User not found',
          'User with this UUID does not exist.',
          'USER_NOT_FOUND',
        );
      }

      const salt = await this.saltService.getSaltByUserId(user.id);
      const hashToCompare = generateHash(uuid, salt!.value);

      if (hash !== hashToCompare) {
        throwError(
          HttpStatus.UNAUTHORIZED,
          'Invalid hash',
          'The provided hash is invalid.',
          'INVALID_HASH',
        );
      }

      if ('lastActiveAt' in rest && rest.lastActiveAt) {
        await this.userStatisticsService.ensureUserActivityStat(
          user.id,
          new Date(rest.lastActiveAt),
        );
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const repo = this.usersRepository as any;
      // A metadata-only request (or one whose unsupported fields were stripped)
      // still verifies ownership, but must not issue an empty TypeORM UPDATE.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const res = Object.keys(rest).length
        ? // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          await repo.update(user.id, rest)
        : { affected: 1 };

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      if (!res.affected) {
        throwError(
          HttpStatus.NOT_FOUND,
          'Error updating user',
          'Error updating user',
          'USER_UPDATE_ERROR',
        );
      }

      if (appVersion && appBuild) {
        await this.usersSettingsRepository.update(
          { user: { id: user.id } },
          { appVersion, appBuild },
        );
      }

      const updatedUser = await this.usersRepository.findOne({
        where: { id: user.id },
      });

      if (!updatedUser) {
        throwError(
          HttpStatus.NOT_FOUND,
          'User not found after update',
          'User not found after update',
          'USER_NOT_FOUND_AFTER_UPDATE',
        );
      }

      if (
        (rest.name !== undefined && rest.name !== user.name) ||
        (rest.emailVerified &&
          (rest.email !== user.email || !user.emailVerified)) ||
        (rest.isRegistered !== undefined &&
          rest.isRegistered !== user.isRegistered)
      ) {
        this.settingsChanges.next(user.id);
      }

      if ('usesWithoutSubscription' in rest) {
        await this.syncSubscriptionUseWithoutFlag(
          user.id,
          Boolean(rest.usesWithoutSubscription),
        );
      }

      return {
        user: updatedUser,
      };
    } catch (error: any) {
      throwError(
        HttpStatus.INTERNAL_SERVER_ERROR,
        'User update error',
        'An error occurred while updating the user.',
        'USER_UPDATE_ERROR',
        error,
      );
    }
  }

  private async syncSubscriptionUseWithoutFlag(
    userId: number,
    usesWithoutSubscription: boolean,
  ): Promise<void> {
    if (!this.subscriptionsService) {
      return;
    }

    try {
      const { plan } = await this.plansService.getActualByUserId(userId);
      await this.subscriptionsService.syncLegacyPlanToUserPlanState(
        userId,
        plan,
      );
    } catch {
      // Preserve the existing best-effort legacy subscription synchronization.
    }
  }

  async updateByIdAndUuid(
    id: number,
    uuid: string,
    updateUserDto: Partial<User>,
  ): Promise<User | null> {
    const user = await this.usersRepository.findOneBy({ id, uuid });

    const { plans, settings, ...rest } = updateUserDto;

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User with this ID and UUID does not exist.',
        'USER_NOT_FOUND',
      );
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const repo = this.usersRepository as any;

    if (
      'usesWithoutSubscription' in rest ||
      'subscriptionRuntime' in rest ||
      'plans' in updateUserDto
    ) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Subscription fields are not allowed here',
        'Subscription fields must be updated through subscription APIs.',
        'SUBSCRIPTION_FIELDS_NOT_ALLOWED',
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    await repo.update(user.id, rest);
    return await this.usersRepository.findOne({
      where: { id: user.id },
    });
  }

  async updateUserSettings(
    userId: number,
    patch: Partial<UserSettings> & {
      initializeThemeSelection?: boolean;
      feedDisplay?: unknown;
      metricTrackingBase?: UserSettings['metricTracking'];
      checkinSettingsBase?: UserSettings['checkinSettings'];
    },
  ): Promise<UserSettings | null> {
    let saved: UserSettings | null;
    if (patch && Object.hasOwn(patch, 'feedDisplay'))
      saved = await this.updateFeedDisplay(userId, patch);
    else if (patch && Object.hasOwn(patch, 'checkinSettingsBase'))
      saved = await this.updateCatalogue(userId, 'checkinSettings', patch);
    else if (patch && Object.hasOwn(patch, 'metricTrackingBase'))
      saved = await this.updateCatalogue(userId, 'metricTracking', patch);
    else saved = await this.persistUserSettings(userId, patch);
    if (saved) this.settingsChanges.next(userId);
    return saved;
  }

  private async updateCatalogue(
    userId: number,
    field: 'metricTracking' | 'checkinSettings',
    patch: Partial<UserSettings> & {
      metricTrackingBase?: UserSettings['metricTracking'];
      checkinSettingsBase?: UserSettings['checkinSettings'];
    },
  ) {
    const label = field === 'metricTracking' ? 'Metric' : 'Check-in';
    if (!Object.hasOwn(patch, field) || Object.keys(patch).length !== 2)
      throw new BadRequestException(
        `Send ${label.toLowerCase()} changes separately`,
      );
    const settings = await this.getUserSettings(userId);
    const previous = settings?.[field] ?? null;
    if (!isDeepStrictEqual(previous, patch[`${field}Base`]))
      throw new ConflictException(`${label} settings have changed`);
    const update =
      field === 'metricTracking'
        ? {
            metricTracking: validateMetricTracking(
              patch.metricTracking,
              settings?.metricTracking,
            ),
          }
        : {
            checkinSettings: validateCheckinSettings(
              patch.checkinSettings,
              settings?.metricTracking,
            ),
          };
    const result = await this.usersSettingsRepository
      .createQueryBuilder()
      .update(UserSettings)
      .set(update)
      .where('"userId" = :userId', { userId })
      .andWhere(`"${field}" IS NOT DISTINCT FROM CAST(:base AS jsonb)`, {
        base: previous === null ? null : JSON.stringify(previous),
      })
      .execute();
    if (result.affected !== 1)
      throw new ConflictException(`${label} settings have changed`);
    return this.getUserSettings(userId);
  }

  private async updateFeedDisplay(
    userId: number,
    patch: { feedDisplay?: unknown },
  ) {
    if (Object.keys(patch).length !== 1)
      throw new BadRequestException('Send feed display changes separately');
    const { section, initial, changes } = parseFeedDisplay(patch.feedDisplay);
    // Initialize from this device only once. Merge each subsequent toggle
    // against the current row, including when another device writes concurrently.
    const query = this.usersSettingsRepository
      .createQueryBuilder()
      .update(UserSettings)
      .set({
        [section]: () =>
          `COALESCE("${section}", CAST(:initial AS jsonb)) || CAST(:changes AS jsonb)`,
      })
      .where('"userId" = :userId', { userId })
      .setParameters({
        initial: JSON.stringify(initial),
        changes: JSON.stringify(changes),
      });
    if (!Object.keys(changes).length) query.andWhere(`"${section}" IS NULL`);
    await query.execute();
    return this.getUserSettings(userId);
  }

  private async persistUserSettings(
    userId: number,
    updateUserSettingsDto: Partial<UserSettings> & {
      initializeThemeSelection?: boolean;
    },
  ): Promise<UserSettings | null> {
    const settings = await this.usersSettingsRepository.findOne({
      where: { user: { id: userId } },
    });

    if (!settings) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User settings not found',
        'User settings not found',
        'USER_SETTINGS_NOT_FOUND',
      );
    }

    const safeSettingsUpdate = pickEditableUserSettings(updateUserSettingsDto);
    const initializeThemeSelection =
      safeSettingsUpdate.initializeThemeSelection === true;
    delete safeSettingsUpdate.initializeThemeSelection;
    const themeSelection =
      safeSettingsUpdate.themeSelection === undefined
        ? undefined
        : validateThemeSelection(safeSettingsUpdate.themeSelection);
    delete safeSettingsUpdate.themeSelection;
    const onboardingVariant = safeSettingsUpdate.onboardingVariant;
    if (
      onboardingVariant != null &&
      ![
        'journal-collage',
        'pastel-refined',
        'quick-start',
        'quick-start-no-entry',
        'pastel-refined-no-entry',
        'direct-entry',
      ].includes(onboardingVariant)
    ) {
      throw new BadRequestException('Invalid onboarding variant');
    }
    // This attribution is write-once, including concurrent requests/devices.
    // Never let ordinary settings saves write a stale copy of this column.
    delete safeSettingsUpdate.onboardingVariant;
    if (
      'checkinAiAnalysisEnabledByDefault' in safeSettingsUpdate &&
      typeof safeSettingsUpdate.checkinAiAnalysisEnabledByDefault !== 'boolean'
    ) {
      throw new BadRequestException('Invalid check-in AI analysis default');
    }
    // Freeze the old shared preference before changing the entry preference.
    // This also protects users whose row has not been backfilled yet.
    if (
      settings?.checkinAiAnalysisEnabledByDefault == null &&
      'aiAnalysisEnabledByDefault' in safeSettingsUpdate &&
      !('checkinAiAnalysisEnabledByDefault' in safeSettingsUpdate)
    ) {
      safeSettingsUpdate.checkinAiAnalysisEnabledByDefault =
        settings?.aiAnalysisEnabledByDefault ?? true;
    }
    delete safeSettingsUpdate.diaryTabVariant;
    if ('metricTracking' in safeSettingsUpdate) {
      safeSettingsUpdate.metricTracking = validateMetricTracking(
        safeSettingsUpdate.metricTracking,
        settings?.metricTracking,
      );
    }
    if ('checkinSettings' in safeSettingsUpdate) {
      safeSettingsUpdate.checkinSettings = validateCheckinSettings(
        safeSettingsUpdate.checkinSettings,
        safeSettingsUpdate.metricTracking ?? settings?.metricTracking,
      );
    }
    if ('aiModel' in safeSettingsUpdate) {
      safeSettingsUpdate.aiModel = compatibleAiModelPreference(
        safeSettingsUpdate.aiModel,
      );
    }

    if (
      'entryMediaAnalysisMode' in safeSettingsUpdate &&
      !['ask', 'always', 'never'].includes(
        safeSettingsUpdate.entryMediaAnalysisMode as string,
      )
    ) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Invalid media analysis setting',
        'Expected ask, always or never.',
        'INVALID_ENTRY_MEDIA_ANALYSIS_MODE',
      );
    }
    const originalVariant = settings.onboardingVariant;
    const saved = Object.keys(safeSettingsUpdate).length
      ? await this.usersSettingsRepository.save({
          ...safeSettingsUpdate,
          // Persistence identity belongs to the authenticated owner's row.
          id: settings.id,
          onboardingVariant: undefined,
          themeSelection: undefined,
        })
      : settings;
    // Write only this column, so concurrent font/language saves cannot restore a stale theme.
    if (themeSelection !== undefined) {
      await this.usersSettingsRepository.update(
        {
          id: settings.id,
          ...(initializeThemeSelection ? { themeSelection: IsNull() } : {}),
        },
        { themeSelection },
      );
    }
    if (onboardingVariant != null) {
      await this.usersSettingsRepository.update(
        { id: settings.id, onboardingVariant: IsNull() },
        { onboardingVariant },
      );
      return this.usersSettingsRepository.findOne({
        where: { user: { id: userId } },
      });
    }
    if (themeSelection !== undefined) {
      return this.usersSettingsRepository.findOne({
        where: { user: { id: userId } },
      });
    }
    return {
      ...settings,
      ...saved,
      onboardingVariant: originalVariant,
      themeSelection: settings.themeSelection,
    };
  }

  async confirmJournalRecovery(
    user: User,
    device: string,
    primaryProof: string,
    code?: string,
    freshJournal = false,
  ) {
    if (
      user.role === Role.ADMIN ||
      !user.isRegistered ||
      !user.emailVerified ||
      !user.email
    )
      throw new ForbiddenException();
    const subject = {
      email: `journal:${freshJournal ? 'new' : 'member'}:${user.id}:${device}:${primaryProof}`,
      destination: user.email,
    };
    if (code !== undefined) {
      if (
        !/^\d{6}$/.test(code) ||
        (await this.codeCore.verify('journal_recovery', subject, code))
          .status !== 'OK'
      )
        throw new ForbiddenException();
      return;
    }
    const challenge = await this.codeCore.send('journal_recovery', subject);
    if (challenge.status !== 'SENT' || !challenge.code) return;
    const settings = await this.getUserSettings(user.id);
    const copy = {
      uk: [
        'Відновлення головного пристрою Nemory',
        'Введи цей код у Nemory на підключеному Android, щоб зробити його головним. Якщо ти цього не просив, проігноруй лист.',
      ],
      en: [
        'Recover your primary Nemory device',
        'Enter this code in Nemory on your linked Android to make it primary. If you did not request this, ignore this email.',
      ],
      de: [
        'Nemory-Hauptgerät wiederherstellen',
        'Gib diesen Code in Nemory auf deinem verbundenen Android-Gerät ein, um es zum Hauptgerät zu machen. Falls du das nicht angefordert hast, ignoriere diese E-Mail.',
      ],
      pl: [
        'Odzyskaj główne urządzenie Nemory',
        'Wpisz ten kod w Nemory na połączonym urządzeniu z Androidem, aby ustawić je jako główne. Jeśli nie wysłano takiej prośby, zignoruj tę wiadomość.',
      ],
    };
    const freshCopy = {
      uk: [
        'Нова синхронізація Nemory',
        'Введи код, лише якщо хочеш почати нову синхронізацію. Попередній щоденник залишиться зашифрованим окремо, а старі пристрої буде від’єднано.',
      ],
      en: [
        'Start a new Nemory journal sync',
        'Enter this code only to start a new sync. Your previous journal will stay encrypted separately and previous devices will be disconnected.',
      ],
      de: [
        'Neue Nemory-Synchronisierung',
        'Gib diesen Code nur ein, wenn du eine neue Synchronisierung starten möchtest. Das bisherige Tagebuch bleibt separat verschlüsselt und die bisherigen Geräte werden getrennt.',
      ],
      pl: [
        'Nowa synchronizacja Nemory',
        'Wpisz kod tylko w celu rozpoczęcia nowej synchronizacji. Dotychczasowy dziennik pozostanie osobno zaszyfrowany, a poprzednie urządzenia zostaną odłączone.',
      ],
    };
    const messages = freshJournal ? freshCopy : copy;
    const [title, message] =
      messages[settings?.lang as keyof typeof copy] ?? messages.en;
    await this.emailsService.send(
      [user.email],
      title,
      '/auth/journal-recovery',
      { title, message, code: challenge.code },
    );
  }

  async sendVerificationCodeForDelete(
    email: string,
  ): Promise<SendDeleteCodeResult> {
    const user = await this.findByEmail(email);

    if (!user) {
      await sleep(200 + Math.random() * 200);
      return { status: 'SENT' };
    }

    const { status, code, retryAfterSec } = await this.codeCore.send(
      'delete_account',
      { email: email },
    );
    if (status === 'COOLDOWN') return { status, retryAfterSec };

    const lang = user.settings?.lang || 'en';

    await this.emailsService.send(
      [user.email as string],
      lang === Lang.EN
        ? 'Code to delete account'
        : 'Код для видалення облікового запису',
      lang === Lang.EN ? '/auth/delete-account-en' : '/auth/delete-account-uk',
      {
        code: code,
      },
    );

    return { status: 'SENT' };
  }

  async sendVerificationCodeForResetPin(
    email: string,
  ): Promise<SendDeleteCodeResult> {
    const user = await this.findByEmail(email);

    if (!user) {
      await sleep(200 + Math.random() * 200);
      return { status: 'SENT' };
    }

    const { status, code, retryAfterSec } = await this.codeCore.send(
      'reset_pin',
      { email: email },
    );
    if (status === 'COOLDOWN') return { status, retryAfterSec };

    const lang = user.settings?.lang || 'en';

    await this.emailsService.send(
      [user.email as string],
      lang === Lang.EN ? 'Code to reset PIN' : 'Код для скидання PIN-коду',
      lang === Lang.EN ? '/auth/reset-pin-en' : '/auth/reset-pin-uk',
      {
        code: code,
      },
    );

    return { status: 'SENT' };
  }

  async checkCodeForResetPin(email: string, code: string): Promise<boolean> {
    const v = await this.codeCore.verify('reset_pin', { email: email }, code);

    if (v.status !== 'OK') {
      const msg =
        v.status === 'EXPIRED_CODE'
          ? 'The provided code has expired.'
          : v.status === 'ATTEMPTS_EXCEEDED'
            ? 'Maximum attempts exceeded.'
            : 'The provided code is invalid.';
      throwError(HttpStatus.BAD_REQUEST, 'Invalid code', msg, v.status);
    }

    return v.status === 'OK';
  }

  private async verifyDeletionCode(email: string, code: string): Promise<void> {
    const v = await this.codeCore.verify(
      'delete_account',
      { email: email },
      code,
    );
    if (v.status !== 'OK') {
      const msg =
        v.status === 'EXPIRED_CODE'
          ? 'The provided code has expired.'
          : v.status === 'ATTEMPTS_EXCEEDED'
            ? 'Maximum attempts exceeded.'
            : 'The provided code is invalid.';
      throwError(HttpStatus.BAD_REQUEST, 'Invalid code', msg, v.status);
    }
  }

  async deleteAccountByVerificationCode(
    email: string,
    code: string,
    actor?: { id: number; deviceId?: string; proof: unknown },
  ): Promise<VerifyDeleteCodeResult> {
    // The public legacy route must verify ownership before looking up an email.
    if (!actor) await this.verifyDeletionCode(email, code);
    const user = await this.findByEmail(email);

    if (!user) {
      await sleep(250);
      return { status: 'INVALID_CODE' };
    }

    await this.usersRepository.manager.transaction(async (manager) => {
      // Pairing and role transfer take this same lock.
      const locked = await manager.getRepository(User).findOneOrFail({
        where: { id: user.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (locked.email !== user.email) throw new ForbiddenException();
      if (actor && actor.id !== user.id) throw new ForbiddenException();
      if (await control(manager, user.id)) {
        if (!actor?.deviceId || actor.deviceId.startsWith('web-'))
          throw new ForbiddenException({
            code: 'PRIMARY_DEVICE_REQUIRED',
            message:
              'Delete this account from the primary Android device in Nemory. If you lost that device, recover the journal first.',
          });
        const current = await manager.getRepository(UserSession).exist({
          where: { userId: user.id, deviceId: actor.deviceId },
        });
        if (!current) throw new ForbiddenException('PRIMARY_DEVICE_REQUIRED');
        await requireJournalRole(
          manager,
          user.id,
          actor.deviceId,
          actor.proof,
          true,
        );
      }
      if (actor) await this.verifyDeletionCode(email, code);
      await this.deleteUserData(user.id, manager);
    });
    this.accountDeleted.next({ userId: user.id, deviceId: actor?.deviceId });
    this.settingsChanges.next(user.id);
    this.sessionsService.credentialsChanged.next(user.id);

    const lang = user.settings?.lang || 'en';

    await this.emailsService.send(
      [user.email as string],
      lang === Lang.EN ? 'Account deleted' : 'Акаутн видалено',
      lang === Lang.EN
        ? '/auth/account-deleted-en'
        : '/auth/account-deleted-uk',
    );
    return { status: 'OK' };
  }

  async deleteUser(id: number): Promise<void> {
    const user = await this.usersRepository.findOneBy({ id });
    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User not found',
        'USER_NOT_FOUND',
      );
      return;
    }

    await this.deleteUserData(user.id);
    this.settingsChanges.next(user.id);
    this.sessionsService.credentialsChanged.next(user.id);
  }

  /** Internal cleanup only; explicit account deletion keeps its existing contract. */
  async deleteUserIfEligible(
    id: number,
    isEligible: (user: User, manager: EntityManager) => Promise<boolean>,
  ): Promise<boolean> {
    return this.usersRepository.manager.transaction(async (manager) => {
      // Credit purchases take this same lock before creating/refilling a wallet.
      const user = await manager.findOne(User, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user || !(await isEligible(user, manager))) return false;
      await this.deleteUserData(id, manager);
      return true;
    });
  }

  private async deleteUserData(
    id: number,
    manager?: EntityManager,
  ): Promise<void> {
    await this.tokensService.deleteByUserId(id, manager);

    await this.plansService.deleteByUserId(id, manager);

    await this.saltService.deleteSaltByUserId(id, manager);

    await this.sessionsService.deleteByUserId(id, manager);

    await this.commonNotificationsService.deleteReadNotificationsByUserId(
      id,
      manager,
    );
    await this.releaseNotificationsService.deleteSkippedVersionsByUserId(
      id,
      manager,
    );
    await (
      manager?.getRepository(UserSettings) ?? this.usersSettingsRepository
    ).delete({ user: { id } });

    await (manager?.getRepository(User) ?? this.usersRepository).delete(id);
  }

  async deleteUserByUuid(uuid: string): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { uuid } });

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User not found',
        'USER_NOT_FOUND',
      );
      return;
    }

    await this.deleteUser(user.id);
  }

  async deleteAnonymousUserByUuid(uuid: string): Promise<boolean> {
    const user = await this.usersRepository.findOne({ where: { uuid } });

    if (!user || !this.canDeleteAsAnonymous(user)) {
      return false;
    }

    const hasLegacyPaidPlan = await this.plansService.hasPaidPlanByUserId(
      user.id,
    );

    if (hasLegacyPaidPlan) {
      return false;
    }

    const hasV2PaidSubscription =
      (await this.subscriptionsService?.hasPaidStoreSubscriptionForUser(
        user.id,
      )) ?? false;

    if (hasV2PaidSubscription) {
      return false;
    }

    await this.deleteUser(user.id);

    return true;
  }

  private canDeleteAsAnonymous(user: User): boolean {
    return (
      !user.isSystem &&
      !user.isRegistered &&
      !user.email &&
      !user.phone &&
      !user.oauthProvider &&
      !user.oauthProviderId &&
      !user.password
    );
  }
}
