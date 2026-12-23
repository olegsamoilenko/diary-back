import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { SubscriptionsService } from './subscriptions.service';
import { User } from 'src/users/entities/user.entity';
import { UserPlanState } from './entities/user-plan-state.entity';
import { StoreSubscription } from './entities/store-subscription.entity';
import {
  SubscriptionAccessStatus,
  SubscriptionAccessReason,
  SubscriptionBasePlanId,
  SubscriptionBillingStatus,
  SubscriptionProductId,
  SubscriptionRuntime,
  SubscriptionSource,
  StoreSubscriptionProvider,
} from './types';
import { Platform } from 'src/common/types/platform';
import { buildAdvertisingAccess } from './advertising-access';
import { buildAdvertisingRollout } from './advertising-rollout';
import { buildEffectiveAiAccess } from './effective-ai-access';

describe('SubscriptionsService', () => {
  const dataSource = {
    transaction: jest.fn(),
    query: jest.fn(async () => []),
  };
  const plansRepository = {
    findOne: jest.fn(),
  };
  const userPlanStatesRepository = {
    findOne: jest.fn(),
  };
  const storeSubscriptionsRepository = {
    findOne: jest.fn(),
  };
  const googlePlaySubscriptionsService = {
    verifyAndroidSubscription: jest.fn(),
  };
  const paidPlanEventsService = {
    info: jest.fn(),
    warning: jest.fn(),
    conflict: jest.fn(),
  };
  const legacyMapper = {
    toStoreSubscriptionDraft: jest.fn(),
    toUserPlanStateDraft: jest.fn(),
  };

  let service: SubscriptionsService;
  const paymentFinance = { enqueue: jest.fn(async () => {}) };
  const previousAdvertisingFlag = process.env.ADVERTISING_ENABLED;

  beforeEach(() => {
    delete process.env.ADVERTISING_ENABLED;
    jest.useFakeTimers({ now: new Date('2026-07-01T10:00:00.000Z') });
    jest.clearAllMocks();
    service = new SubscriptionsService(
      dataSource as any,
      plansRepository as any,
      userPlanStatesRepository as any,
      storeSubscriptionsRepository as any,
      googlePlaySubscriptionsService as any,
      paidPlanEventsService as any,
      legacyMapper as any,
      undefined,
      paymentFinance as any,
    );
  });

  afterEach(() => {
    if (previousAdvertisingFlag === undefined)
      delete process.env.ADVERTISING_ENABLED;
    else process.env.ADVERTISING_ENABLED = previousAdvertisingFlag;
    jest.useRealTimers();
  });

  it('projects the current mode and wallet without store or private metadata', async () => {
    const wallet = {
      total: 3000,
      used: 2000,
      remaining: 1000,
      debt: 100,
      revoked: 0,
    };
    const subscription = Object.assign(new UserPlanState(), {
      basePlanId: SubscriptionBasePlanId.AD_FREE_Y1,
      name: 'AdFree',
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      currentStoreSubscription: { purchaseToken: 'private-token' },
      metadata: { internal: 'private-data' },
    });
    jest.spyOn(service, 'getCurrentUserSubscription').mockResolvedValueOnce({
      subscription,
      purchasedCredits: wallet,
      aiAccess: buildEffectiveAiAccess(subscription, wallet),
      advertisingAccess: {
        status: 'AD_FREE',
        reason: 'PAID_SUBSCRIPTION',
        validUntil: null,
      },
      advertisingRollout: buildAdvertisingRollout(),
    });
    const result = await service.getSettingsAccess(167, SubscriptionRuntime.V2);
    expect(result).toMatchObject({
      canEnableDefaultAi: true,
      planSummary: {
        basePlanId: 'ad-free-y1',
        advertising: 'AD_FREE',
        aiSource: 'PURCHASED_CREDITS',
        purchasedBalance: 900,
        hasPurchasedHistory: true,
      },
    });
    expect(JSON.stringify(result)).not.toContain('private-');
  });

  it('uses effective access including purchased credits, with the legacy plan fallback', async () => {
    const current = jest.spyOn(service, 'getCurrentUserSubscription');
    current.mockResolvedValueOnce({
      subscription: null,
      aiAccess: { status: SubscriptionAccessStatus.ACTIVE },
    } as any);
    await expect(
      service.canEnableDefaultAi(167, SubscriptionRuntime.V2),
    ).resolves.toBe(true);
    current.mockResolvedValueOnce({
      subscription: { accessStatus: SubscriptionAccessStatus.ACTIVE },
      aiAccess: { status: SubscriptionAccessStatus.BLOCKED },
    } as any);
    await expect(
      service.canEnableDefaultAi(167, SubscriptionRuntime.V2),
    ).resolves.toBe(false);
    plansRepository.findOne.mockImplementationOnce(async () => ({ id: 1 }));
    legacyMapper.toUserPlanStateDraft.mockReturnValueOnce({
      accessStatus: SubscriptionAccessStatus.ACTIVE,
    });
    await expect(
      service.canEnableDefaultAi(167, SubscriptionRuntime.LEGACY_COMPAT),
    ).resolves.toBe(true);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it('enables rollout only for the explicit server flag without changing entitlement', async () => {
    jest
      .spyOn(service, 'refreshEffectiveAccessState')
      .mockResolvedValue({ subscription: null } as any);
    process.env.ADVERTISING_ENABLED = 'true';
    const enabled = await service.getCurrentUserSubscription(167);
    expect(enabled.advertisingRollout.enabled).toBe(true);
    expect(enabled.advertisingAccess.status).toBe('UNKNOWN');
    process.env.ADVERTISING_ENABLED = 'false';
    expect(
      (await service.getCurrentUserSubscription(167)).advertisingRollout
        .enabled,
    ).toBe(false);
  });

  describe('elapsed Google Play period reconciliation', () => {
    let state: any;
    let store: any;
    let manager: any;
    const wallet = {
      total: 5000,
      used: 85,
      remaining: 4915,
      debt: 0,
      revoked: 0,
    };

    beforeEach(() => {
      store = {
        id: 901,
        userId: 167,
        purchaseToken: 'purchase-token',
        provider: StoreSubscriptionProvider.GOOGLE_PLAY,
        lastOrderId: 'GPA.new',
      };
      state = {
        id: 10,
        userId: 167,
        source: SubscriptionSource.GOOGLE_PLAY,
        basePlanId: SubscriptionBasePlanId.AD_FREE_M1,
        billingStatus: SubscriptionBillingStatus.ACTIVE,
        accessStatus: SubscriptionAccessStatus.LIMITED,
        expiryTime: new Date('2026-06-30T10:00:00.000Z'),
        currentStoreSubscriptionId: store.id,
        currentStoreSubscription: store,
        usedCredits: 0,
        inputUsedCredits: 0,
        outputUsedCredits: 0,
        creditsLimit: 0,
        metadata: {
          accessReason: SubscriptionAccessReason.SUBSCRIPTION_EXPIRED,
        },
      };
      jest.spyOn(service, 'refreshEffectiveAccessState').mockImplementation(
        async () =>
          ({
            subscription: state,
            purchasedCredits: wallet,
            aiAccess: buildEffectiveAiAccess(state, wallet),
          }) as any,
      );
      (storeSubscriptionsRepository.findOne as any)
        .mockReset()
        .mockResolvedValue(store);
      (googlePlaySubscriptionsService.verifyAndroidSubscription as any)
        .mockReset()
        .mockResolvedValue(
          verifiedGooglePlaySubscription({
            storeData: {
              basePlanId: SubscriptionBasePlanId.AD_FREE_M1,
              productId: SubscriptionProductId.NEMORY_AD_FREE,
              storeStatus: SubscriptionBillingStatus.EXPIRED,
              expiryTime: state.expiryTime,
            },
            googleData: { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' },
          }),
        );
      manager = createManager({
        findOne: (jest.fn() as any).mockImplementation(async (entity: any) =>
          entity === StoreSubscription ? store : state,
        ),
      });
      (dataSource.transaction as any)
        .mockReset()
        .mockImplementation((work: any) => work(manager));
    });

    afterEach(() => {
      jest.restoreAllMocks();
      storeSubscriptionsRepository.findOne.mockReset();
      googlePlaySubscriptionsService.verifyAndroidSubscription.mockReset();
      dataSource.transaction.mockReset();
    });

    it.each([
      SubscriptionBasePlanId.AD_FREE_M1,
      SubscriptionBasePlanId.AD_FREE_Y1,
    ])(
      'confirms expiration for %s, enables ad entitlement and preserves purchased credits',
      async (basePlanId) => {
        state.basePlanId = basePlanId;
        (
          googlePlaySubscriptionsService.verifyAndroidSubscription as any
        ).mockResolvedValue(
          verifiedGooglePlaySubscription({
            storeData: {
              basePlanId,
              productId: SubscriptionProductId.NEMORY_AD_FREE,
              storeStatus: SubscriptionBillingStatus.EXPIRED,
              expiryTime: state.expiryTime,
            },
          }),
        );
        const result = await service.getCurrentUserSubscription(167);
        expect(result.subscription?.billingStatus).toBe(
          SubscriptionBillingStatus.EXPIRED,
        );
        expect(result.advertisingAccess.status).toBe('AD_SUPPORTED');
        expect(result.purchasedCredits).toEqual(wallet);
        expect(result.aiAccess?.status).toBe(SubscriptionAccessStatus.ACTIVE);
        expect(paidPlanEventsService.info).toHaveBeenCalledWith(
          expect.objectContaining({
            eventType: 'SUBSCRIPTIONS_GOOGLE_PLAY_RECONCILED',
          }),
        );
      },
    );

    it('keeps renewed paid periods ad-free instead of assuming expiration from the old date', async () => {
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockResolvedValue(
        verifiedGooglePlaySubscription({
          storeData: { basePlanId: SubscriptionBasePlanId.AD_FREE_M1 },
        }),
      );
      const result = await service.getCurrentUserSubscription(167);
      expect(result.subscription?.billingStatus).toBe(
        SubscriptionBillingStatus.ACTIVE,
      );
      expect(result.advertisingAccess.status).toBe('AD_FREE');
    });

    it('fails closed and retries after cooldown when Google verification fails', async () => {
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockRejectedValue(new Error('offline'));
      expect(
        (await service.getCurrentUserSubscription(167)).advertisingAccess
          .status,
      ).toBe('UNKNOWN');
      await service.getCurrentUserSubscription(167);
      expect(
        googlePlaySubscriptionsService.verifyAndroidSubscription,
      ).toHaveBeenCalledTimes(1);
      jest.setSystemTime(new Date('2026-07-01T10:01:01.000Z'));
      await service.getCurrentUserSubscription(167);
      expect(
        googlePlaySubscriptionsService.verifyAndroidSubscription,
      ).toHaveBeenCalledTimes(2);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('coalesces concurrent entitlement requests', async () => {
      await Promise.all([
        service.getCurrentUserSubscription(167),
        service.getCurrentUserSubscription(167),
      ]);
      expect(
        googlePlaySubscriptionsService.verifyAndroidSubscription,
      ).toHaveBeenCalledTimes(1);
    });

    it.each([
      'future',
      'blocked',
      'wrong-owner',
      'other-store',
      'confirmed-expired',
    ])('does not reconcile %s', async (condition) => {
      if (condition === 'future') state.expiryTime = new Date('2026-08-01');
      if (condition === 'blocked')
        state.accessStatus = SubscriptionAccessStatus.BLOCKED;
      if (condition === 'wrong-owner') store.userId = 999;
      if (condition === 'other-store')
        state.source = SubscriptionSource.APP_STORE;
      if (condition === 'confirmed-expired')
        state.billingStatus = SubscriptionBillingStatus.EXPIRED;
      await service.getCurrentUserSubscription(167);
      expect(
        googlePlaySubscriptionsService.verifyAndroidSubscription,
      ).not.toHaveBeenCalled();
    });

    it.each(['transfer', 'new-purchase', 'renewal', 'blocked'])(
      'does not overwrite %s while Play responds',
      async (change) => {
        (
          googlePlaySubscriptionsService.verifyAndroidSubscription as any
        ).mockImplementation(async () => {
          if (change === 'transfer') store.userId = 999;
          if (change === 'new-purchase') state.currentStoreSubscriptionId = 902;
          if (change === 'renewal') state.expiryTime = new Date('2026-08-01');
          if (change === 'blocked')
            state.accessStatus = SubscriptionAccessStatus.BLOCKED;
          return verifiedGooglePlaySubscription();
        });
        await service.getCurrentUserSubscription(167);
        expect(manager.save).not.toHaveBeenCalled();
        expect(manager.update).not.toHaveBeenCalled();
      },
    );
  });

  function createManager(overrides: Partial<Record<string, jest.Mock>> = {}) {
    return {
      query: jest.fn(async () => []),
      findOne: jest.fn(),
      create: jest.fn((_entity: any, payload: any) => ({
        id: 10,
        ...payload,
      })),
      merge: jest.fn((_entity: any, target: any, payload: any) =>
        Object.assign(target, payload),
      ),
      save: jest.fn(async (_entity: any, payload: any) => payload),
      update: jest.fn(async () => ({ affected: 1 })),
      ...overrides,
    };
  }

  function verifiedGooglePlaySubscription(overrides: Record<string, any> = {}) {
    return {
      storeData: {
        platform: Platform.ANDROID,
        regionCode: 'UA',
        productId: SubscriptionProductId.NEMORY,
        basePlanId: SubscriptionBasePlanId.LITE_M1,
        purchaseToken: 'purchase-token',
        linkedPurchaseToken: null,
        lastOrderId: 'GPA.new',
        storeStatus: SubscriptionBillingStatus.ACTIVE,
        startTime: new Date('2026-06-26T10:00:00.000Z'),
        expiryTime: new Date('2026-07-26T10:00:00.000Z'),
        autoRenewEnabled: true,
        price: 394.99,
        currency: 'UAH',
        ...overrides.storeData,
      },
      paymentData: {
        platform: Platform.ANDROID,
        regionCode: 'UA',
        orderId: 'GPA.new',
        amount: 394.99,
        currency: 'UAH',
      },
      googleData: {
        subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        ...overrides.googleData,
      },
    };
  }

  it('returns the current subscription state for a user with store subscription relation', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: 901,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 40000,
      usedCredits: 120,
      useWithoutSubscription: false,
      metadata: { accessReason: SubscriptionAccessReason.NONE },
    };
    const storeSubscription = { id: 901 };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(subscription)
        .mockResolvedValueOnce(storeSubscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.getCurrentUserSubscription(167);

    expect(result).toEqual({
      subscription: {
        ...subscription,
        currentStoreSubscription: storeSubscription,
      },
      advertisingRollout: {
        enabled: false,
        interstitialPolicy: expect.any(Object),
        placements: {
          todayNative: false,
          todayOtherDaysNative: false,
          calendarTodayNative: false,
          calendarOtherDaysNative: false,
          entriesNative: false,
          plannerNative: false,
          communityNative: false,
          conversationsNative: false,
          banner: false,
          interstitial: false,
          rewarded: false,
          rewardedInterstitial: false,
          appOpen: false,
        },
      },
      advertisingAccess: {
        status: 'AD_FREE',
        reason: 'PAID_SUBSCRIPTION',
        validUntil: '2026-07-26T10:00:00.000Z',
      },
    });
    expect(manager.findOne).toHaveBeenCalledWith(UserPlanState, {
      where: { userId: 167 },
      lock: { mode: 'pessimistic_write' },
    });
    expect(manager.findOne).toHaveBeenCalledWith(StoreSubscription, {
      where: { id: 901 },
    });
  });

  it('keeps the paid period ad-free when refreshing exhausted AI access', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: null,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 30000,
      usedCredits: 30000,
      useWithoutSubscription: true,
      metadata: { accessReason: SubscriptionAccessReason.NONE },
    };
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce(subscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.getCurrentUserSubscription(167);

    expect(result.subscription?.accessStatus).toBe(
      SubscriptionAccessStatus.LIMITED,
    );
    expect(result.advertisingAccess).toEqual({
      status: 'AD_FREE',
      reason: 'PAID_SUBSCRIPTION',
      validUntil: '2026-07-26T10:00:00.000Z',
    });
  });

  it('adds purchased-credit AI access without changing the limited subscription state', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: null,
      source: SubscriptionSource.NONE,
      basePlanId: null,
      billingStatus: SubscriptionBillingStatus.NONE,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      expiryTime: null,
      creditsLimit: 0,
      usedCredits: 0,
      useWithoutSubscription: false,
      metadata: {
        accessReason: SubscriptionAccessReason.PLAN_SELECTION_REQUIRED,
      },
    };
    const purchasedCredits = {
      total: 5_000,
      used: 200,
      remaining: 4_800,
      debt: 0,
    };
    const creditWalletService = {
      getSummary: jest.fn(async () => purchasedCredits),
    };
    const walletAwareService = new SubscriptionsService(
      dataSource as any,
      plansRepository as any,
      userPlanStatesRepository as any,
      storeSubscriptionsRepository as any,
      googlePlaySubscriptionsService as any,
      paidPlanEventsService as any,
      legacyMapper as any,
      creditWalletService as any,
    );
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce(subscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await walletAwareService.getCurrentUserSubscription(167);

    expect(result).toEqual({
      subscription,
      purchasedCredits,
      advertisingRollout: {
        enabled: false,
        interstitialPolicy: expect.any(Object),
        placements: {
          todayNative: false,
          todayOtherDaysNative: false,
          calendarTodayNative: false,
          calendarOtherDaysNative: false,
          entriesNative: false,
          plannerNative: false,
          communityNative: false,
          conversationsNative: false,
          banner: false,
          interstitial: false,
          rewarded: false,
          rewardedInterstitial: false,
          appOpen: false,
        },
      },
      advertisingAccess: {
        status: 'AD_SUPPORTED',
        reason: 'NO_SUBSCRIPTION',
        validUntil: null,
      },
      aiAccess: {
        status: SubscriptionAccessStatus.ACTIVE,
        source: 'PURCHASED_CREDITS',
        reason: SubscriptionAccessReason.NONE,
        availableCredits: 4_800,
        minimumRequiredCredits: 500,
        planRemainingCredits: 0,
        purchasedCreditsRemaining: 4_800,
      },
    });
    expect(subscription.accessStatus).toBe(SubscriptionAccessStatus.LIMITED);
  });

  it('moves wallet debt into used credits when an active plan becomes available', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: null,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.BASE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 30_000,
      usedCredits: 0,
      inputUsedCredits: 0,
      outputUsedCredits: 0,
      useWithoutSubscription: false,
      metadata: { accessReason: SubscriptionAccessReason.NONE },
    };
    const debtSummary = {
      total: 0,
      used: 100,
      remaining: 0,
      debt: 100,
      revoked: 0,
    };
    const settledSummary = {
      total: 0,
      used: 0,
      remaining: 0,
      debt: 0,
      revoked: 0,
    };
    const creditWalletService = {
      getSummary: jest.fn(async () => debtSummary),
      settleDebtWithManager: jest.fn(async () => ({
        settledCredits: 100,
        summary: settledSummary,
      })),
    };
    const walletAwareService = new SubscriptionsService(
      dataSource as any,
      plansRepository as any,
      userPlanStatesRepository as any,
      storeSubscriptionsRepository as any,
      googlePlaySubscriptionsService as any,
      paidPlanEventsService as any,
      legacyMapper as any,
      creditWalletService as any,
    );
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce(subscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await walletAwareService.getCurrentUserSubscription(167);

    expect(creditWalletService.settleDebtWithManager).toHaveBeenCalledWith(
      manager,
      167,
      30_000,
      { subscriptionId: 10, basePlanId: SubscriptionBasePlanId.BASE_M1 },
    );
    expect(result).toEqual({
      subscription: expect.objectContaining({
        usedCredits: 100,
        metadata: expect.objectContaining({
          walletDebtSettledCredits: 100,
        }),
      }),
      purchasedCredits: settledSummary,
      advertisingRollout: {
        enabled: false,
        interstitialPolicy: expect.any(Object),
        placements: {
          todayNative: false,
          todayOtherDaysNative: false,
          calendarTodayNative: false,
          calendarOtherDaysNative: false,
          entriesNative: false,
          plannerNative: false,
          communityNative: false,
          conversationsNative: false,
          banner: false,
          interstitial: false,
          rewarded: false,
          rewardedInterstitial: false,
          appOpen: false,
        },
      },
      advertisingAccess: {
        status: 'AD_FREE',
        reason: 'PAID_SUBSCRIPTION',
        validUntil: '2026-07-26T10:00:00.000Z',
      },
      aiAccess: expect.objectContaining({
        status: SubscriptionAccessStatus.ACTIVE,
        availableCredits: 29_900,
        planRemainingCredits: 29_900,
        purchasedCreditsRemaining: 0,
      }),
    });
  });

  it('reports purchased credits below the request reserve as insufficient', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: null,
      source: SubscriptionSource.NONE,
      basePlanId: null,
      billingStatus: SubscriptionBillingStatus.NONE,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      expiryTime: null,
      creditsLimit: 0,
      usedCredits: 0,
      useWithoutSubscription: true,
      metadata: {
        accessReason: SubscriptionAccessReason.USE_WITHOUT_SUBSCRIPTION,
      },
    };
    const purchasedCredits = {
      total: 5_000,
      used: 4_600,
      remaining: 400,
      debt: 0,
    };
    const walletAwareService = new SubscriptionsService(
      dataSource as any,
      plansRepository as any,
      userPlanStatesRepository as any,
      storeSubscriptionsRepository as any,
      googlePlaySubscriptionsService as any,
      paidPlanEventsService as any,
      legacyMapper as any,
      { getSummary: jest.fn(async () => purchasedCredits) } as any,
    );
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce(subscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(
      walletAwareService.getCurrentUserSubscription(167),
    ).resolves.toEqual({
      subscription,
      purchasedCredits,
      advertisingRollout: {
        enabled: false,
        interstitialPolicy: expect.any(Object),
        placements: {
          todayNative: false,
          todayOtherDaysNative: false,
          calendarTodayNative: false,
          calendarOtherDaysNative: false,
          entriesNative: false,
          plannerNative: false,
          communityNative: false,
          conversationsNative: false,
          banner: false,
          interstitial: false,
          rewarded: false,
          rewardedInterstitial: false,
          appOpen: false,
        },
      },
      advertisingAccess: {
        status: 'AD_SUPPORTED',
        reason: 'NO_SUBSCRIPTION',
        validUntil: null,
      },
      aiAccess: {
        status: SubscriptionAccessStatus.LIMITED,
        source: 'NONE',
        reason: SubscriptionAccessReason.INSUFFICIENT_AI_CREDITS,
        availableCredits: 400,
        minimumRequiredCredits: 500,
        planRemainingCredits: 0,
        purchasedCreditsRemaining: 400,
      },
    });
  });

  it('returns null when the user has not been migrated yet', async () => {
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce(null),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(service.getCurrentUserSubscription(167)).resolves.toEqual({
      subscription: null,
      advertisingRollout: {
        enabled: false,
        interstitialPolicy: expect.any(Object),
        placements: {
          todayNative: false,
          todayOtherDaysNative: false,
          calendarTodayNative: false,
          calendarOtherDaysNative: false,
          entriesNative: false,
          plannerNative: false,
          communityNative: false,
          conversationsNative: false,
          banner: false,
          interstitial: false,
          rewarded: false,
          rewardedInterstitial: false,
          appOpen: false,
        },
      },
      advertisingAccess: {
        status: 'UNKNOWN',
        reason: 'UNVERIFIED',
        validUntil: null,
      },
    });
  });

  it('refreshes canceled paid subscriptions to limited after their paid period expires', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.BASE_M1,
      billingStatus: SubscriptionBillingStatus.CANCELED,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      expiryTime: new Date('2026-06-27T11:37:44.938Z'),
      creditsLimit: 80000,
      usedCredits: 236,
      useWithoutSubscription: false,
      currentStoreSubscriptionId: 901,
      metadata: { accessReason: SubscriptionAccessReason.NONE },
    };
    const storeSubscription = { id: 901 };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(subscription)
        .mockResolvedValueOnce(storeSubscription),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.refreshEffectiveAccessState(
      167,
      new Date('2026-06-27T11:43:07.715Z'),
    );

    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      subscription,
      expect.objectContaining({
        accessStatus: SubscriptionAccessStatus.LIMITED,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.SUBSCRIPTION_CANCELED,
        }),
      }),
    );
    expect(result).toEqual({
      subscription: expect.objectContaining({
        accessStatus: SubscriptionAccessStatus.LIMITED,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.SUBSCRIPTION_CANCELED,
        }),
        currentStoreSubscription: storeSubscription,
      }),
    });
  });

  it('returns current subscription from bootstrap when user is already on V2 runtime', async () => {
    const subscription = {
      id: 10,
      userId: 167,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({
          id: 167,
          subscriptionRuntime: SubscriptionRuntime.V2,
        })
        .mockResolvedValueOnce(subscription),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.bootstrap(167, { appBuild: 227 });

    expect(result).toEqual({
      subscription,
      runtime: SubscriptionRuntime.V2,
      activated: false,
    });
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('syncs legacy plan and activates V2 runtime from bootstrap', async () => {
    const now = new Date('2026-06-26T10:00:00.000Z');
    const user = {
      id: 167,
      usesWithoutSubscription: false,
      subscriptionRuntime: SubscriptionRuntime.LEGACY_COMPAT,
    };
    const legacyPlan = {
      id: 58,
      userId: 167,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      planStatus: SubscriptionBillingStatus.ACTIVE,
      actual: true,
    };
    const draft = {
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      name: 'Lite',
      price: 394.99,
      currency: 'UAH',
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      startTime: now,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 40000,
      usedCredits: 120,
      inputUsedCredits: 70,
      outputUsedCredits: 50,
      useWithoutSubscription: false,
      currentStoreSubscriptionId: null,
      legacyPlanId: 58,
      metadata: { legacyActual: true },
    };
    (legacyMapper.toStoreSubscriptionDraft as any).mockReturnValueOnce(null);
    (legacyMapper.toUserPlanStateDraft as any).mockReturnValueOnce(draft);
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(legacyPlan)
        .mockResolvedValueOnce(null),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.bootstrap(
      167,
      { appBuild: 227, appVersion: '2.2.7' },
      now,
    );

    expect(legacyMapper.toUserPlanStateDraft).toHaveBeenCalledWith(
      167,
      legacyPlan,
      {
        now,
        useWithoutSubscription: false,
        currentStoreSubscriptionId: null,
      },
    );
    expect(manager.create).toHaveBeenCalledWith(UserPlanState, draft);
    expect(manager.save).toHaveBeenCalledWith(
      UserPlanState,
      expect.objectContaining({ legacyPlanId: 58 }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
    expect(result).toEqual({
      subscription: expect.objectContaining({ legacyPlanId: 58 }),
      runtime: SubscriptionRuntime.V2,
      activated: true,
    });
  });

  it.each([{}, { isFirstInstall: false }])(
    'preserves an existing paid subscription during initial ensure (%j)',
    async (dto) => {
      const existing = {
        id: 10,
        userId: 167,
        basePlanId: SubscriptionBasePlanId.LITE_M1,
      };
      const manager = createManager({
        findOne: (jest.fn() as any)
          .mockResolvedValueOnce({ id: 167 })
          .mockResolvedValueOnce(existing),
      });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );

      const result = await service.ensureInitialState(167, dto);

      expect(result).toEqual({ subscription: existing, created: false });
      expect(manager.create).not.toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalledWith(
        User,
        expect.objectContaining({
          subscriptionRuntime: SubscriptionRuntime.V2,
        }),
      );
    },
  );

  it('creates a start trial from initial ensure when subscription state is missing', async () => {
    const now = new Date('2026-06-26T10:00:00.000Z');
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(null),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.ensureInitialState(167, {}, now);

    expect(result).toEqual({
      subscription: expect.objectContaining({
        userId: 167,
        source: SubscriptionSource.TRIAL,
        basePlanId: SubscriptionBasePlanId.START,
        billingStatus: SubscriptionBillingStatus.NONE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        creditsLimit: 5000,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
          trialUsed: true,
          trialStartedAt: '2026-06-26T10:00:00.000Z',
          trialExpiryTime: '2026-07-03T10:00:00.000Z',
        }),
      }),
      created: true,
    });
    expect(manager.create).toHaveBeenCalledWith(
      UserPlanState,
      expect.objectContaining({
        basePlanId: SubscriptionBasePlanId.START,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
  });

  it.each([
    [{ isFirstInstall: false }, false],
    [{}, true],
    [{ isFirstInstall: true }, true],
  ])(
    'persists free mode for a returning install (%j, server flag %s)',
    async (dto, usesWithoutSubscription) => {
      const now = new Date('2026-06-26T10:00:00.000Z');
      const manager = createManager({
        findOne: (jest.fn() as any)
          .mockResolvedValueOnce({ id: 167, usesWithoutSubscription })
          .mockResolvedValueOnce(null),
      });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );

      const result = await service.ensureInitialState(167, dto, now);

      expect(result).toEqual({
        subscription: expect.objectContaining({
          userId: 167,
          source: SubscriptionSource.NONE,
          basePlanId: null,
          billingStatus: SubscriptionBillingStatus.NONE,
          accessStatus: SubscriptionAccessStatus.LIMITED,
          creditsLimit: 0,
          useWithoutSubscription: true,
          metadata: expect.objectContaining({
            accessReason: SubscriptionAccessReason.USE_WITHOUT_SUBSCRIPTION,
            trialUsed: true,
          }),
        }),
        created: true,
      });
      expect(manager.create).toHaveBeenCalledWith(
        UserPlanState,
        expect.objectContaining({
          source: SubscriptionSource.NONE,
          basePlanId: null,
          useWithoutSubscription: true,
        }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        User,
        expect.objectContaining({
          subscriptionRuntime: SubscriptionRuntime.V2,
          usesWithoutSubscription: true,
        }),
      );
    },
  );

  it.each([null, { basePlanId: null, metadata: { trialUsed: true } }])(
    'rejects a repeat trial on a known device before or after state initialization (%j)',
    async (existing) => {
      const manager = createManager({
        findOne: (jest.fn() as any)
          .mockResolvedValueOnce({ id: 167, usesWithoutSubscription: true })
          .mockResolvedValueOnce(existing),
      });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );
      await expect(service.startTrial(167)).rejects.toThrow();
      expect(manager.create).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    },
  );

  it('starts a new trial subscription state for a user without subscription state', async () => {
    const now = new Date('2026-06-26T10:00:00.000Z');
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(null),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.startTrial(167, now);

    expect(result.subscription).toEqual(
      expect.objectContaining({
        userId: 167,
        source: SubscriptionSource.TRIAL,
        basePlanId: SubscriptionBasePlanId.START,
        name: 'Start',
        price: 0,
        currency: null,
        billingStatus: SubscriptionBillingStatus.NONE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        creditsLimit: 5000,
        usedCredits: 0,
        inputUsedCredits: 0,
        outputUsedCredits: 0,
        useWithoutSubscription: false,
        currentStoreSubscriptionId: null,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
          trialUsed: true,
          trialStartedAt: '2026-06-26T10:00:00.000Z',
          trialExpiryTime: '2026-07-03T10:00:00.000Z',
        }),
      }),
    );
    expect(manager.findOne).toHaveBeenCalledWith(User, {
      where: { id: 167 },
      lock: { mode: 'pessimistic_write' },
    });
    expect(manager.findOne).toHaveBeenCalledWith(UserPlanState, {
      where: { userId: 167 },
      lock: { mode: 'pessimistic_write' },
    });
    expect(manager.create).toHaveBeenCalledWith(
      UserPlanState,
      expect.objectContaining({
        basePlanId: SubscriptionBasePlanId.START,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
  });

  it('turns an unused no-plan state into a trial state', async () => {
    const now = new Date('2026-06-26T10:00:00.000Z');
    const existing = {
      id: 10,
      userId: 167,
      basePlanId: null,
      metadata: { legacyReason: 'NO_PLAN' },
      legacyPlanId: null,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(existing),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.startTrial(167, now);

    expect(result.subscription).toEqual(
      expect.objectContaining({
        id: 10,
        basePlanId: SubscriptionBasePlanId.START,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
          legacyReason: 'NO_PLAN',
          trialUsed: true,
        }),
      }),
    );
    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existing,
      expect.objectContaining({
        basePlanId: SubscriptionBasePlanId.START,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
  });

  it('rejects a repeated trial when the user already has subscription history', async () => {
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce({
          id: 10,
          userId: 167,
          basePlanId: SubscriptionBasePlanId.START,
          metadata: { trialUsed: true },
        }),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(service.startTrial(167)).rejects.toThrow();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('moves a credit-exceeded trial state to use-without-subscription', async () => {
    const existing = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.TRIAL,
      basePlanId: SubscriptionBasePlanId.START,
      name: 'Start',
      price: 0,
      currency: null,
      billingStatus: SubscriptionBillingStatus.NONE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      startTime: new Date('2026-06-26T10:00:00.000Z'),
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 5000,
      usedCredits: 5000,
      inputUsedCredits: 3000,
      outputUsedCredits: 2000,
      useWithoutSubscription: false,
      currentStoreSubscriptionId: null,
      legacyPlanId: null,
      metadata: { accessReason: SubscriptionAccessReason.CREDIT_EXCEEDED },
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(existing),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.useWithoutSubscription(167);

    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existing,
      expect.objectContaining({
        source: SubscriptionSource.NONE,
        basePlanId: null,
        name: 'None',
        price: 0,
        currency: null,
        billingStatus: SubscriptionBillingStatus.NONE,
        accessStatus: SubscriptionAccessStatus.LIMITED,
        useWithoutSubscription: true,
        currentStoreSubscriptionId: null,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.USE_WITHOUT_SUBSCRIPTION,
        }),
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      UserPlanState,
      expect.objectContaining({
        useWithoutSubscription: true,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
    expect(result.subscription).toEqual(
      expect.objectContaining({
        accessStatus: SubscriptionAccessStatus.LIMITED,
        useWithoutSubscription: true,
        currentStoreSubscriptionId: null,
      }),
    );
  });

  it('rejects use-without-subscription for active paid credit-exceeded period', async () => {
    const existing = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      name: 'Lite',
      price: 394.99,
      currency: 'UAH',
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      startTime: new Date('2026-06-26T10:00:00.000Z'),
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      creditsLimit: 40000,
      usedCredits: 40000,
      inputUsedCredits: 20000,
      outputUsedCredits: 20000,
      useWithoutSubscription: false,
      currentStoreSubscriptionId: 901,
      legacyPlanId: null,
      metadata: { accessReason: SubscriptionAccessReason.CREDIT_EXCEEDED },
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(existing),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(service.useWithoutSubscription(167)).rejects.toThrow();

    expect(manager.merge).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('rejects use-without-subscription when initial state has not been ensured', async () => {
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(null),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(service.useWithoutSubscription(167)).rejects.toThrow();

    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('continues without AI without erasing the expired subscription identity', async () => {
    const user = {
      id: 167,
      usesWithoutSubscription: false,
      subscriptionRuntime: SubscriptionRuntime.V2,
    };
    const existing = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      name: 'Lite',
      price: 394.99,
      currency: 'UAH',
      billingStatus: SubscriptionBillingStatus.EXPIRED,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      startTime: new Date('2026-05-26T10:00:00.000Z'),
      expiryTime: new Date('2026-06-26T10:00:00.000Z'),
      creditsLimit: 30_000,
      usedCredits: 12_000,
      inputUsedCredits: 7_000,
      outputUsedCredits: 5_000,
      useWithoutSubscription: false,
      currentStoreSubscriptionId: 901,
      legacyPlanId: 71,
      metadata: {
        accessReason: SubscriptionAccessReason.SUBSCRIPTION_EXPIRED,
      },
    };
    const writeManager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(existing),
    });
    const readManager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce({ id: 901 }),
    });
    (dataSource.transaction as any)
      .mockImplementationOnce((work: any) => work(writeManager))
      .mockImplementationOnce((work: any) => work(readManager));

    const result = await service.continueWithoutAi(167);

    expect(writeManager.merge.mock.calls[0][2]).toEqual({
      useWithoutSubscription: true,
      metadata: expect.objectContaining({
        accessReason: SubscriptionAccessReason.SUBSCRIPTION_EXPIRED,
        freeModeSelectedAt: expect.any(String),
      }),
    });
    expect(writeManager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ usesWithoutSubscription: true }),
    );
    expect(result.subscription).toEqual(
      expect.objectContaining({
        source: SubscriptionSource.GOOGLE_PLAY,
        basePlanId: SubscriptionBasePlanId.LITE_M1,
        currentStoreSubscriptionId: 901,
        legacyPlanId: 71,
        useWithoutSubscription: true,
      }),
    );
  });

  it('creates Google Play store subscription and updates current user plan state', async () => {
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(verifiedGooglePlaySubscription());
    const existingState = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.TRIAL,
      basePlanId: SubscriptionBasePlanId.START,
      billingStatus: SubscriptionBillingStatus.NONE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      currentStoreSubscriptionId: null,
      usedCredits: 120,
      inputUsedCredits: 70,
      outputUsedCredits: 50,
      metadata: { trialUsed: true },
      legacyPlanId: null,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingState),
      create: jest.fn((_entity: any, payload: any) => ({
        id: _entity === StoreSubscription ? 901 : 10,
        ...payload,
      })),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.subscribeGooglePlay(167, {
      packageName: 'app.package',
      purchaseToken: 'purchase-token',
    });
    expect(paymentFinance.enqueue).toHaveBeenCalledWith(
      manager,
      expect.objectContaining({
        lastOrderId: 'GPA.new',
        basePlanId: SubscriptionBasePlanId.LITE_M1,
      }),
      'app.package',
    );

    expect(
      googlePlaySubscriptionsService.verifyAndroidSubscription,
    ).toHaveBeenCalledWith('app.package', 'purchase-token');
    expect(manager.create).toHaveBeenCalledWith(
      StoreSubscription,
      expect.objectContaining({
        userId: 167,
        provider: StoreSubscriptionProvider.GOOGLE_PLAY,
        purchaseToken: 'purchase-token',
        basePlanId: SubscriptionBasePlanId.LITE_M1,
        lastOrderId: 'GPA.new',
      }),
    );
    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existingState,
      expect.objectContaining({
        source: SubscriptionSource.GOOGLE_PLAY,
        basePlanId: SubscriptionBasePlanId.LITE_M1,
        billingStatus: SubscriptionBillingStatus.ACTIVE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        currentStoreSubscriptionId: 901,
        creditsLimit: 30000,
        usedCredits: 0,
        inputUsedCredits: 0,
        outputUsedCredits: 0,
        useWithoutSubscription: false,
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        subscription: expect.objectContaining({
          currentStoreSubscriptionId: 901,
          currentStoreSubscription: expect.objectContaining({
            id: 901,
            purchaseToken: 'purchase-token',
          }),
        }),
        storeSubscription: expect.objectContaining({
          id: 901,
          purchaseToken: 'purchase-token',
        }),
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ subscriptionRuntime: SubscriptionRuntime.V2 }),
    );
    expect(paidPlanEventsService.info).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SUBSCRIPTIONS_GOOGLE_PLAY_SUBSCRIBED',
        userId: 167,
        purchaseToken: 'purchase-token',
        orderId: 'GPA.new',
      }),
    );
  });

  it.each([
    [false, SubscriptionBasePlanId.AD_FREE_M1],
    [true, SubscriptionBasePlanId.AD_FREE_M1],
    [false, SubscriptionBasePlanId.AD_FREE_Y1],
    [true, SubscriptionBasePlanId.AD_FREE_Y1],
  ] as const)(
    'supports ad-free purchase/restore (existing=%s, plan=%s) without AI credits',
    async (existing, basePlanId) => {
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockResolvedValueOnce(
        verifiedGooglePlaySubscription({
          storeData: {
            productId: SubscriptionProductId.NEMORY_AD_FREE,
            basePlanId,
          },
        }),
      );
      const manager = createManager({
        findOne: (jest.fn() as any)
          .mockResolvedValueOnce({ id: 167 })
          .mockResolvedValueOnce(
            existing ? { id: 901, userId: 167, lastOrderId: 'GPA.old' } : null,
          )
          .mockResolvedValueOnce(
            existing
              ? {
                  id: 10,
                  userId: 167,
                  currentStoreSubscriptionId: 901,
                  usedCredits: 0,
                  metadata: {},
                }
              : null,
          ),
        create: jest.fn((_entity: any, payload: any) => ({
          id: _entity === StoreSubscription ? 901 : 10,
          ...payload,
        })),
      });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );
      const { subscription } = await service.subscribeGooglePlay(167, {
        packageName: 'app.package',
        purchaseToken: 'purchase-token',
      });
      expect(subscription).toEqual(
        expect.objectContaining({
          basePlanId,
          name: 'AdFree',
          creditsLimit: 0,
          usedCredits: 0,
          accessStatus: SubscriptionAccessStatus.LIMITED,
          billingStatus: SubscriptionBillingStatus.ACTIVE,
        }),
      );
      expect(buildAdvertisingAccess(subscription).status).toBe('AD_FREE');
      const wallet = { total: 0, used: 0, remaining: 0, debt: 0, revoked: 0 };
      expect(buildEffectiveAiAccess(subscription, wallet).status).toBe(
        SubscriptionAccessStatus.LIMITED,
      );
      expect(
        buildEffectiveAiAccess(subscription, {
          ...wallet,
          total: 5000,
          remaining: 5000,
        }),
      ).toEqual(
        expect.objectContaining({
          status: SubscriptionAccessStatus.ACTIVE,
          source: 'PURCHASED_CREDITS',
          planRemainingCredits: 0,
          availableCredits: 5000,
        }),
      );
    },
  );

  it('preserves spent AI credits when a scheduled downgrade reissues the current paid token', async () => {
    const existingState = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: 800,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
      usedCredits: 12000,
      inputUsedCredits: 8000,
      outputUsedCredits: 4000,
      metadata: {},
    };
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        storeData: {
          deferredReplacementProductId: 'nemory_ad_free',
          linkedPurchaseToken: 'old-token',
        },
      }),
    );
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingState),
      create: jest.fn((_entity: any, payload: any) => ({
        id: _entity === StoreSubscription ? 901 : 10,
        ...payload,
      })),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );
    const { subscription } = await service.subscribeGooglePlay(167, {
      packageName: 'app.package',
      purchaseToken: 'new-token',
    });
    expect(subscription).toEqual(
      expect.objectContaining({
        currentStoreSubscriptionId: 901,
        basePlanId: SubscriptionBasePlanId.LITE_M1,
        creditsLimit: 30000,
        usedCredits: 12000,
        inputUsedCredits: 8000,
        outputUsedCredits: 4000,
      }),
    );
  });

  it('does not let expiry of a replaced token overwrite the new current subscription', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce({
      id: 800,
      userId: 167,
    });
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        storeData: { storeStatus: SubscriptionBillingStatus.EXPIRED },
      }),
    );
    const current = {
      id: 10,
      userId: 167,
      currentStoreSubscriptionId: 901,
      usedCredits: 12000,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 800, userId: 167, lastOrderId: 'GPA.old' })
        .mockResolvedValueOnce(current),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );
    const result = await service.handleGooglePlayPubSub(
      'app.package',
      'old-token',
      13,
    );
    expect('subscription' in result ? result.subscription : undefined).toBe(
      current,
    );
    expect(manager.save).not.toHaveBeenCalledWith(
      UserPlanState,
      expect.anything(),
    );
  });

  it('rejects Google Play tokens with a different obfuscated account id', async () => {
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        googleData: {
          externalAccountIdentifiers: {
            obfuscatedExternalAccountId: 'another-user-uuid',
          },
        },
      }),
    );
    const manager = createManager({
      findOne: (jest.fn() as any).mockResolvedValueOnce({
        id: 167,
        uuid: 'current-user-uuid',
      }),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(
      service.subscribeGooglePlay(167, {
        packageName: 'app.package',
        purchaseToken: 'purchase-token',
        obfuscatedAccountId: 'current-user-uuid',
      }),
    ).rejects.toThrow();

    expect(manager.findOne).toHaveBeenCalledTimes(1);
    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
    expect(paidPlanEventsService.conflict).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SUBSCRIPTIONS_GOOGLE_PLAY_OBFUSCATED_ACCOUNT_MISMATCH',
        userId: 167,
        purchaseToken: 'purchase-token',
        metadata: expect.objectContaining({
          clientObfuscatedAccountId: 'current-user-uuid',
          googleObfuscatedAccountId: 'another-user-uuid',
          userUuid: 'current-user-uuid',
        }),
      }),
    );
  });

  it('rejects active Google Play tokens already linked to another user', async () => {
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(verifiedGooglePlaySubscription());
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce({ id: 167 })
        .mockResolvedValueOnce({
          id: 901,
          userId: 999,
          purchaseToken: 'purchase-token',
          lastOrderId: 'GPA.old',
          basePlanId: SubscriptionBasePlanId.LITE_M1,
          storeStatus: SubscriptionBillingStatus.ACTIVE,
          expiryTime: new Date('2026-07-20T10:00:00.000Z'),
          legacyPlanId: null,
        }),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await expect(
      service.subscribeGooglePlay(167, {
        packageName: 'app.package',
        purchaseToken: 'purchase-token',
      }),
    ).rejects.toThrow();

    expect(manager.save).not.toHaveBeenCalled();
    expect(paidPlanEventsService.conflict).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SUBSCRIPTIONS_GOOGLE_PLAY_TOKEN_ALREADY_LINKED',
        userId: 167,
        purchaseToken: 'purchase-token',
        metadata: expect.objectContaining({
          existingUserId: 999,
          requestedUserId: 167,
        }),
      }),
    );
  });

  it.each([503, 429, 'ETIMEDOUT'])(
    'NA-13 propagates Google failure %s during missing-store recovery',
    async (code) => {
      (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce(null);
      const error = Object.assign(new Error('Google unavailable'), { code });
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockRejectedValueOnce(error);
      await expect(
        service.handleGooglePlayPubSub('app.package', 'missing-token', 2),
      ).rejects.toBe(error);
    },
  );

  it.each([404, 410])(
    'NA-13 acknowledges permanently missing Google token (%s)',
    async (status) => {
      (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce(null);
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockRejectedValueOnce({ response: { status } });
      await expect(
        service.handleGooglePlayPubSub('app.package', 'missing-token', 2),
      ).resolves.toMatchObject({
        handled: false,
        reason: 'STORE_SUBSCRIPTION_NOT_FOUND',
      });
    },
  );

  it.each([SubscriptionRuntime.LEGACY_COMPAT, SubscriptionRuntime.V2])(
    'NA-13 preserves normal legacy/bootstrap sync for %s callers',
    async (runtime) => {
      const manager = createManager({
        findOne: jest
          .fn<any>()
          .mockResolvedValue({ id: 167, subscriptionRuntime: runtime }),
      });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );
      const sync = jest
        .spyOn(service as any, 'syncLegacyPlanToUserPlanStateWithManager')
        .mockResolvedValue({ userId: 167 });
      await service.syncLegacyPlanToUserPlanState(167, null);
      expect(sync).toHaveBeenCalledTimes(1);
      sync.mockRestore();
    },
  );

  it('NA-13 keeps initial state recovery when a V2 account has no persisted state', async () => {
    const manager = createManager({
      findOne: jest
        .fn<any>()
        .mockResolvedValueOnce({
          id: 167,
          subscriptionRuntime: SubscriptionRuntime.V2,
        })
        .mockResolvedValueOnce(null),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );
    const sync = jest
      .spyOn(service as any, 'syncLegacyPlanToUserPlanStateWithManager')
      .mockResolvedValue({ userId: 167 });
    await service.syncLegacyPlanToUserPlanState(
      167,
      null,
      new Date(),
      undefined,
      { preserveV2State: true },
    );
    expect(sync).toHaveBeenCalledTimes(1);
    sync.mockRestore();
  });

  it('ignores Pub/Sub tokens missing from store subscriptions when Google has no obfuscated account id', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce(null);
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(verifiedGooglePlaySubscription());

    const result = await service.handleGooglePlayPubSub(
      'app.package',
      'missing-token',
      2,
    );

    expect(result).toEqual({
      handled: false,
      reason: 'STORE_SUBSCRIPTION_NOT_FOUND',
    });
    expect(
      googlePlaySubscriptionsService.verifyAndroidSubscription,
    ).toHaveBeenCalledWith('app.package', 'missing-token');
    expect(paidPlanEventsService.info).not.toHaveBeenCalled();
    expect(paidPlanEventsService.conflict).not.toHaveBeenCalled();
  });

  it.each([
    [false, SubscriptionBasePlanId.AD_FREE_M1],
    [true, SubscriptionBasePlanId.AD_FREE_M1],
    [false, SubscriptionBasePlanId.AD_FREE_Y1],
    [true, SubscriptionBasePlanId.AD_FREE_Y1],
  ] as const)(
    'accepts ad-free Pub/Sub purchase/renewal without granting AI credits (existing=%s, plan=%s)',
    async (existing, basePlanId) => {
      const store = {
        id: 901,
        userId: 167,
        purchaseToken: 'purchase-token',
        lastOrderId: 'GPA.old',
        basePlanId,
      };
      (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce(
        existing ? store : null,
      );
      (
        googlePlaySubscriptionsService.verifyAndroidSubscription as any
      ).mockResolvedValueOnce(
        verifiedGooglePlaySubscription({
          storeData: {
            productId: SubscriptionProductId.NEMORY_AD_FREE,
            basePlanId,
          },
          googleData: {
            externalAccountIdentifiers: {
              obfuscatedExternalAccountId: 'user-uuid',
            },
          },
        }),
      );
      const findOne = jest.fn() as any;
      if (existing) {
        findOne.mockResolvedValueOnce(store).mockResolvedValueOnce({
          id: 10,
          userId: 167,
          currentStoreSubscriptionId: 901,
          basePlanId,
          creditsLimit: 0,
          usedCredits: 0,
          metadata: {},
        });
      } else {
        findOne
          .mockResolvedValueOnce({
            id: 167,
            uuid: 'user-uuid',
            subscriptionRuntime: SubscriptionRuntime.V2,
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null);
      }
      const manager = createManager({ findOne });
      (dataSource.transaction as any).mockImplementationOnce((work: any) =>
        work(manager),
      );

      const result = await service.handleGooglePlayPubSub(
        'app.package',
        'purchase-token',
        existing ? 2 : 4,
      );

      expect(result).toEqual(
        expect.objectContaining({
          handled: true,
          subscription: expect.objectContaining({
            basePlanId,
            billingStatus: SubscriptionBillingStatus.ACTIVE,
            creditsLimit: 0,
            usedCredits: 0,
            inputUsedCredits: 0,
            outputUsedCredits: 0,
          }),
        }),
      );
      expect(paidPlanEventsService.conflict).not.toHaveBeenCalled();
      if (!('subscription' in result) || !result.subscription) {
        throw new Error('Missing subscription');
      }
      expect(buildAdvertisingAccess(result.subscription).status).toBe(
        'AD_FREE',
      );
      expect(result.subscription.accessStatus).not.toBe(
        SubscriptionAccessStatus.ACTIVE,
      );
    },
  );

  it('recovers a missing Pub/Sub store subscription using Google obfuscated account id', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce(null);
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        googleData: {
          externalAccountIdentifiers: {
            obfuscatedExternalAccountId: 'user-uuid',
          },
        },
      }),
    );
    const user = {
      id: 167,
      uuid: 'user-uuid',
      subscriptionRuntime: SubscriptionRuntime.V2,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.handleGooglePlayPubSub(
      'app.package',
      'purchase-token',
      4,
    );

    expect(manager.findOne).toHaveBeenCalledWith(User, {
      where: { uuid: 'user-uuid' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(manager.create).toHaveBeenCalledWith(
      StoreSubscription,
      expect.objectContaining({
        userId: 167,
        provider: StoreSubscriptionProvider.GOOGLE_PLAY,
        purchaseToken: 'purchase-token',
        lastOrderId: 'GPA.new',
      }),
    );
    expect(manager.create).toHaveBeenCalledWith(
      UserPlanState,
      expect.objectContaining({
        userId: 167,
        source: SubscriptionSource.GOOGLE_PLAY,
        billingStatus: SubscriptionBillingStatus.ACTIVE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        currentStoreSubscriptionId: 10,
        metadata: expect.objectContaining({
          notificationType: 4,
          googleSubscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          accessReason: SubscriptionAccessReason.NONE,
        }),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        recovered: true,
        subscription: expect.objectContaining({
          userId: 167,
          currentStoreSubscriptionId: 10,
        }),
        storeSubscription: expect.objectContaining({
          userId: 167,
          purchaseToken: 'purchase-token',
        }),
      }),
    );
    expect(paidPlanEventsService.info).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SUBSCRIPTIONS_PUBSUB_RECOVERED_FROM_OBFUSCATED_ACCOUNT',
        source: expect.any(String),
        userId: 167,
        purchaseToken: 'purchase-token',
        orderId: 'GPA.new',
      }),
    );
  });

  it('updates store subscription and user plan state from Pub/Sub', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce({
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
    });
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(verifiedGooglePlaySubscription());
    const existingStoreSubscription = {
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
      lastOrderId: 'GPA.old',
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      storeStatus: SubscriptionBillingStatus.ACTIVE,
      expiryTime: new Date('2026-07-20T10:00:00.000Z'),
      legacyPlanId: null,
    };
    const existingState = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.LIMITED,
      currentStoreSubscriptionId: 901,
      usedCredits: 40000,
      inputUsedCredits: 20000,
      outputUsedCredits: 20000,
      useWithoutSubscription: true,
      metadata: { trialUsed: true },
      legacyPlanId: null,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(existingStoreSubscription)
        .mockResolvedValueOnce(existingState),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    const result = await service.handleGooglePlayPubSub(
      'app.package',
      'purchase-token',
      2,
    );

    expect(
      googlePlaySubscriptionsService.verifyAndroidSubscription,
    ).toHaveBeenCalledWith('app.package', 'purchase-token');
    expect(manager.merge).toHaveBeenCalledWith(
      StoreSubscription,
      existingStoreSubscription,
      expect.objectContaining({
        lastOrderId: 'GPA.new',
        storeStatus: SubscriptionBillingStatus.ACTIVE,
        rawStoreData: expect.objectContaining({
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        }),
      }),
    );
    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existingState,
      expect.objectContaining({
        billingStatus: SubscriptionBillingStatus.ACTIVE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        usedCredits: 0,
        inputUsedCredits: 0,
        outputUsedCredits: 0,
        useWithoutSubscription: false,
        currentStoreSubscriptionId: 901,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
        }),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        subscription: expect.objectContaining({
          currentStoreSubscriptionId: 901,
          currentStoreSubscription: expect.objectContaining({
            id: 901,
            purchaseToken: 'purchase-token',
          }),
        }),
        storeSubscription: expect.objectContaining({
          id: 901,
          purchaseToken: 'purchase-token',
        }),
      }),
    );
    expect(paidPlanEventsService.info).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SUBSCRIPTIONS_PUBSUB_UPDATED',
        source: expect.any(String),
        userId: 167,
        purchaseToken: 'purchase-token',
        orderId: 'GPA.new',
        oldOrderId: 'GPA.old',
      }),
    );
  });

  it('keeps access active for a scheduled pause notification while Google still returns ACTIVE', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce({
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
    });
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        storeData: {
          storeStatus: SubscriptionBillingStatus.ACTIVE,
          lastOrderId: 'GPA.same',
          expiryTime: new Date('2026-07-26T10:00:00.000Z'),
        },
        googleData: {
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        },
      }),
    );

    const existingStoreSubscription = {
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
      lastOrderId: 'GPA.same',
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      storeStatus: SubscriptionBillingStatus.ACTIVE,
      expiryTime: new Date('2026-07-20T10:00:00.000Z'),
      legacyPlanId: null,
    };
    const existingState = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      currentStoreSubscriptionId: 901,
      usedCredits: 100,
      inputUsedCredits: 40,
      outputUsedCredits: 60,
      useWithoutSubscription: false,
      metadata: { trialUsed: true },
      legacyPlanId: null,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(existingStoreSubscription)
        .mockResolvedValueOnce(existingState),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await service.handleGooglePlayPubSub('app.package', 'purchase-token', 11);

    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existingState,
      expect.objectContaining({
        billingStatus: SubscriptionBillingStatus.ACTIVE,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        usedCredits: 100,
        inputUsedCredits: 40,
        outputUsedCredits: 60,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
          notificationType: 11,
          googleSubscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        }),
      }),
    );
  });

  it('limits access when Google Pub/Sub verifies the subscription as paused', async () => {
    (storeSubscriptionsRepository.findOne as any).mockResolvedValueOnce({
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
    });
    (
      googlePlaySubscriptionsService.verifyAndroidSubscription as any
    ).mockResolvedValueOnce(
      verifiedGooglePlaySubscription({
        storeData: {
          storeStatus: SubscriptionBillingStatus.PAUSED,
          lastOrderId: 'GPA.same',
          expiryTime: new Date('2026-07-26T10:00:00.000Z'),
        },
        googleData: {
          subscriptionState: 'SUBSCRIPTION_STATE_PAUSED',
        },
      }),
    );

    const existingStoreSubscription = {
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
      lastOrderId: 'GPA.same',
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      storeStatus: SubscriptionBillingStatus.ACTIVE,
      expiryTime: new Date('2026-07-20T10:00:00.000Z'),
      legacyPlanId: null,
    };
    const existingState = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      currentStoreSubscriptionId: 901,
      usedCredits: 100,
      inputUsedCredits: 40,
      outputUsedCredits: 60,
      useWithoutSubscription: false,
      metadata: { trialUsed: true },
      legacyPlanId: null,
    };
    const manager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(existingStoreSubscription)
        .mockResolvedValueOnce(existingState),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any).mockImplementationOnce((work: any) =>
      work(manager),
    );

    await service.handleGooglePlayPubSub('app.package', 'purchase-token', 10);

    expect(manager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existingState,
      expect.objectContaining({
        billingStatus: SubscriptionBillingStatus.PAUSED,
        accessStatus: SubscriptionAccessStatus.LIMITED,
        usedCredits: 100,
        inputUsedCredits: 40,
        outputUsedCredits: 60,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.BILLING_PAUSED,
          notificationType: 10,
          googleSubscriptionState: 'SUBSCRIPTION_STATE_PAUSED',
        }),
      }),
    );
  });

  it('keeps canceled Google Play subscriptions active until expiry and limits them after Google expires them', async () => {
    const existingState = {
      id: 10,
      userId: 167,
      source: SubscriptionSource.GOOGLE_PLAY,
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      currentStoreSubscriptionId: 901,
      usedCredits: 100,
      inputUsedCredits: 40,
      outputUsedCredits: 60,
      useWithoutSubscription: false,
      metadata: { trialUsed: true },
      legacyPlanId: null,
    };

    (storeSubscriptionsRepository.findOne as any)
      .mockResolvedValueOnce({
        id: 901,
        userId: 167,
        purchaseToken: 'purchase-token',
      })
      .mockResolvedValueOnce({
        id: 901,
        userId: 167,
        purchaseToken: 'purchase-token',
      });
    (googlePlaySubscriptionsService.verifyAndroidSubscription as any)
      .mockResolvedValueOnce(
        verifiedGooglePlaySubscription({
          storeData: {
            storeStatus: SubscriptionBillingStatus.CANCELED,
            lastOrderId: 'GPA.same',
            expiryTime: new Date('2026-07-26T10:00:00.000Z'),
          },
          googleData: {
            subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
          },
        }),
      )
      .mockResolvedValueOnce(
        verifiedGooglePlaySubscription({
          storeData: {
            storeStatus: SubscriptionBillingStatus.EXPIRED,
            lastOrderId: 'GPA.same',
            expiryTime: new Date('2026-07-26T10:00:00.000Z'),
          },
          googleData: {
            subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
          },
        }),
      );

    const canceledStoreSubscription = {
      id: 901,
      userId: 167,
      purchaseToken: 'purchase-token',
      lastOrderId: 'GPA.same',
      basePlanId: SubscriptionBasePlanId.LITE_M1,
      storeStatus: SubscriptionBillingStatus.ACTIVE,
      expiryTime: new Date('2026-07-20T10:00:00.000Z'),
      legacyPlanId: null,
    };
    const expiredStoreSubscription = {
      ...canceledStoreSubscription,
      storeStatus: SubscriptionBillingStatus.CANCELED,
      expiryTime: new Date('2026-07-26T10:00:00.000Z'),
    };
    const canceledManager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(canceledStoreSubscription)
        .mockResolvedValueOnce(existingState),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    const expiredManager = createManager({
      findOne: (jest.fn() as any)
        .mockResolvedValueOnce(expiredStoreSubscription)
        .mockResolvedValueOnce({
          ...existingState,
          billingStatus: SubscriptionBillingStatus.CANCELED,
          accessStatus: SubscriptionAccessStatus.ACTIVE,
        }),
      save: jest.fn(async (_entity: any, payload: any) => payload),
    });
    (dataSource.transaction as any)
      .mockImplementationOnce((work: any) => work(canceledManager))
      .mockImplementationOnce((work: any) => work(expiredManager));

    await service.handleGooglePlayPubSub('app.package', 'purchase-token', 3);
    await service.handleGooglePlayPubSub('app.package', 'purchase-token', 13);

    expect(canceledManager.merge).toHaveBeenCalledWith(
      UserPlanState,
      existingState,
      expect.objectContaining({
        billingStatus: SubscriptionBillingStatus.CANCELED,
        accessStatus: SubscriptionAccessStatus.ACTIVE,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.NONE,
        }),
      }),
    );
    expect(expiredManager.merge).toHaveBeenCalledWith(
      UserPlanState,
      expect.any(Object),
      expect.objectContaining({
        billingStatus: SubscriptionBillingStatus.EXPIRED,
        accessStatus: SubscriptionAccessStatus.LIMITED,
        metadata: expect.objectContaining({
          accessReason: SubscriptionAccessReason.SUBSCRIPTION_EXPIRED,
        }),
      }),
    );
  });
});
