import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { JwtService } from '@nestjs/jwt';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { Repository } from 'typeorm';
import { AiPreferencesService } from '../ai/ai-preferences.service';
import { DEFAULT_AI_PREFERENCES } from '../ai/ai-preferences.defaults';
import { UserSession } from './entities/user-session.entity';
import { UsersService } from '../users/users.service';
import type { SupportService } from '../support/support.service';
import { SupportMessageCategory } from '../support/types';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { SubscriptionRuntime } from '../subscriptions/types';
import { SessionsService } from './sessions.service';
import { userAccessClaims } from './user-access-claims';
import {
  mobileSessionTracker,
  WebLinkAuthController,
} from './web-link.controller';

describe('web device authentication', () => {
  const oldSecret = process.env.JWT_SECRET;
  const oldKey = process.env.WEB_LINK_SERVICE_SECRET;
  const secret = 'test-session-signing-key';
  const user = {
    id: 21,
    subscriptionRuntime: SubscriptionRuntime.V2,
    uuid: 'anonymous-phone-user',
    name: 'Guest',
    password: null,
  };
  const id = '30f93da7-993a-4a89-a8e4-31c725534cc3';
  const jwt = new JwtService({ secret });
  it('limits verified mobile sessions separately behind Core and keeps invalid tokens in the IP bucket', () => {
    const tracker = (token: string) =>
      mobileSessionTracker({
        ip: '127.0.0.1',
        headers: { authorization: 'Bearer ' + token },
      });
    const device = (deviceId: string, ttl: number) =>
      jwt.sign({ id: user.id, deviceId }, { expiresIn: ttl });
    expect(tracker(device('tablet', 60))).not.toBe(
      tracker(device('phone', 60)),
    );
    expect(tracker(device('phone', 60))).toBe(tracker(device('phone', 120)));
    expect(tracker(device('tablet', -1))).toBe('127.0.0.1');
    expect(tracker('invalid')).toBe('127.0.0.1');
  });
  const users = {
    changeProfileName: jest.fn<UsersService['changeProfileName']>(),
    findById: jest.fn<UsersService['findById']>(),
    getUserSettings: jest.fn<UsersService['getUserSettings']>(),
    updateUserSettings: jest.fn<UsersService['updateUserSettings']>(),
  };
  const devices = {
    manager: { query: jest.fn<() => Promise<unknown[]>>() },
    exist: jest.fn<Repository<UserSession>['exist']>(),
    delete: jest.fn(),
  };
  const sessions = {
    journalDevicesChanged: { next: jest.fn() },
    issueTokens: jest.fn(),
    journalSession: jest.fn<SessionsService['journalSession']>(),
  };
  const preferences = {
    getForUser: jest.fn<AiPreferencesService['getForUser']>(),
    patchForUser: jest.fn<AiPreferencesService['patchForUser']>(),
  };
  const subscriptions = {
    canEnableDefaultAi: jest.fn<SubscriptionsService['canEnableDefaultAi']>(),
    getSettingsAccess: jest.fn<SubscriptionsService['getSettingsAccess']>(),
  };
  const support = { createMessage: jest.fn<SupportService['createMessage']>() };
  const api = new WebLinkAuthController(
    jwt,
    users as unknown as UsersService,
    sessions as unknown as SessionsService,
    devices as unknown as Repository<UserSession>,
    preferences as unknown as AiPreferencesService,
    subscriptions as unknown as SubscriptionsService,
    support as unknown as SupportService,
  );
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.JWT_SECRET = secret;
    process.env.WEB_LINK_SERVICE_SECRET =
      'test-web-link-service-secret-0000001';
    users.findById.mockResolvedValue(
      user as Awaited<ReturnType<UsersService['findById']>>,
    );
    devices.exist.mockResolvedValue(true);
    devices.manager.query.mockResolvedValue([
      { primary_device: 'test-android' },
    ]);
    sessions.journalSession.mockResolvedValue('test-android');
    preferences.getForUser.mockResolvedValue({
      prefsJson: DEFAULT_AI_PREFERENCES,
      rowVersion: 1,
      updatedAt: new Date().toISOString(),
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('sends only validated messages from the active browser owner to the shared support service', async () => {
    const token = jwt.sign(
      { subject: userAccessClaims(user, secret), deviceId: id },
      { audience: 'nemory-web-session' },
    );
    const message = {
      email: 'user@example.org',
      category: SupportMessageCategory.BUG,
      title: 'Title',
      text: 'Text',
    };
    const body = { token, owner: user.id, message };
    await expect(api.support({ ...body, owner: user.id + 1 })).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(api.support({ ...body, token: '' })).rejects.toThrow(
      UnauthorizedException,
    );
    for (const patch of [
      { email: 'wrong' },
      { title: ' ' },
      { title: 'a'.repeat(256) },
      { text: '  ' },
      { text: 'x'.repeat(10001) },
      { category: undefined },
    ]) {
      await expect(
        api.support({ ...body, message: { ...message, ...patch } }),
      ).rejects.toThrow(BadRequestException);
    }
    expect(support.createMessage).not.toHaveBeenCalled();
    support.createMessage.mockResolvedValue({ status: 'OK' });
    await expect(api.support(body)).resolves.toEqual({ status: 'OK' });
    expect(support.createMessage).toHaveBeenCalledWith(user.id, message);
    expect(support.createMessage).toHaveBeenCalledTimes(1);
  });
  it('changes only the linked owner name and rejects mixed or stale profile edits', async () => {
    const token = jwt.sign(
      { subject: userAccessClaims(user, secret), deviceId: id },
      { audience: 'nemory-web-session' },
    );
    const profileName = { base: user.name, name: '  Анна  ' };
    for (const patch of [
      { profileName, lang: 'uk' },
      { profileName: { ...profileName, id: 7 } },
      { profileName: { ...profileName, email: 'x@example.com' } },
      { profileName: { name: 'Test' } },
      ...[null, 1, '  ', 'a\nb', 'a'.repeat(256)].map((name) => ({
        profileName: { ...profileName, name },
      })),
    ]) {
      await expect(api.settings({ token, patch })).rejects.toThrow(
        BadRequestException,
      );
    }
    await expect(
      api.settings({
        token,
        patch: {
          profileName: { ...profileName, base: 'Stale' },
        },
      }),
    ).rejects.toThrow(ConflictException);
    devices.exist.mockResolvedValueOnce(false);
    await expect(
      api.settings({ token, patch: { profileName } }),
    ).rejects.toThrow(UnauthorizedException);
    expect(users.changeProfileName).not.toHaveBeenCalled();
    users.getUserSettings.mockResolvedValue(
      {} as Awaited<ReturnType<UsersService['getUserSettings']>>,
    );
    const result = await api.settings({ token, patch: { profileName } });
    expect(users.changeProfileName).toHaveBeenCalledWith(
      user.id,
      user.name,
      'Анна',
    );
    expect(result.profile).toMatchObject({
      name: 'Анна',
      uuid: user.uuid,
      canEditName: true,
    });
    expect(users.updateUserSettings).not.toHaveBeenCalled();
  });
  it('exposes only picker models and checks effective access before enabling automatic analysis', async () => {
    const token = jwt.sign(
      { subject: userAccessClaims(user, secret), deviceId: id },
      { audience: 'nemory-web-session' },
    );
    for (const [stored, current] of [
      ['gpt-5.6-terra', 'gpt-6.1-terra'],
      ['qwen3.8-max', 'qwen4-max'],
      ['claude-opus-5', 'claude-sonnet-5-5'],
      ['gpt-5-mini', 'gpt-6.1-terra'],
    ]) {
      users.getUserSettings.mockResolvedValue({
        aiModel: stored,
        aiAnalysisEnabledByDefault: true,
        checkinAiAnalysisEnabledByDefault: null,
        entryMediaAnalysisMode: 'ask',
        shortAiReflectionEnabled: false,
      } as Awaited<ReturnType<UsersService['getUserSettings']>>);
      await expect(api.settings({ token })).resolves.toMatchObject({
        aiModel: current,
        checkinAiAnalysisEnabledByDefault: true,
        selectableModels: ['gpt-6.1-terra', 'qwen4-max', 'claude-sonnet-5-5'],
      });
    }
    expect(subscriptions.canEnableDefaultAi).not.toHaveBeenCalled();
    expect(subscriptions.getSettingsAccess).not.toHaveBeenCalled();
    subscriptions.canEnableDefaultAi.mockResolvedValue(false);
    subscriptions.getSettingsAccess.mockResolvedValue({
      canEnableDefaultAi: false,
      planSummary: { purchasedBalance: 0, aiSource: 'NONE' },
    } as Awaited<ReturnType<SubscriptionsService['getSettingsAccess']>>);
    await expect(
      api.settings({ token, includeAiAccess: true }),
    ).resolves.toMatchObject({
      canEnableDefaultAi: false,
      planSummary: { purchasedBalance: 0 },
    });
    expect(subscriptions.getSettingsAccess).toHaveBeenCalledWith(
      user.id,
      SubscriptionRuntime.V2,
    );
    await expect(
      api.settings({ token, patch: { planSummary: { purchasedBalance: 1 } } }),
    ).rejects.toThrow(BadRequestException);
    for (const patch of [
      { aiModel: 'gpt-5-mini' },
      { aiModel: 'gpt-image-2.5-flare' },
      { entryMediaAnalysisMode: 'all' },
      { shortAiReflectionEnabled: 'false' },
      { checkinAiAnalysisEnabledByDefault: 1 },
      { aiAnalysisEnabledByDefault: true },
      { checkinAiAnalysisEnabledByDefault: true },
      { canEnableDefaultAi: true },
    ])
      await expect(api.settings({ token, patch })).rejects.toThrow();
    expect(users.updateUserSettings).not.toHaveBeenCalled();
    for (const patch of [
      { aiModel: 'qwen4-max' },
      { entryMediaAnalysisMode: 'always' },
      { shortAiReflectionEnabled: true },
      { aiAnalysisEnabledByDefault: false },
    ]) {
      await api.settings({ token, patch });
      expect(users.updateUserSettings).toHaveBeenLastCalledWith(user.id, patch);
    }
    subscriptions.canEnableDefaultAi.mockResolvedValue(true);
    const patch = { checkinAiAnalysisEnabledByDefault: true };
    await api.settings({ token, patch });
    expect(subscriptions.canEnableDefaultAi).toHaveBeenLastCalledWith(
      user.id,
      SubscriptionRuntime.V2,
    );
    expect(users.updateUserSettings).toHaveBeenLastCalledWith(user.id, patch);
  });

  it('limits web settings changes to the owner of an active browser session', async () => {
    const token = jwt.sign(
      { subject: userAccessClaims(user, secret), deviceId: id },
      { audience: 'nemory-web-session' },
    );
    await expect(
      api.settings({ token, patch: { userId: 999 } }),
    ).rejects.toThrow();
    devices.exist.mockResolvedValueOnce(false);
    await expect(
      api.settings({ token, patch: { timeFormat: '12h' } }),
    ).rejects.toThrow(UnauthorizedException);
    expect(users.updateUserSettings).not.toHaveBeenCalled();
    users.getUserSettings.mockResolvedValue({ timeFormat: '12h' } as Awaited<
      ReturnType<UsersService['getUserSettings']>
    >);
    await expect(
      api.settings({ token, patch: { timeFormat: '12h' } }),
    ).resolves.toMatchObject({ owner: user.id, timeFormat: '12h' });
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, {
      timeFormat: '12h',
    });
    const calendar = { dateFormat: 'mdy', firstDayOfWeek: 0 };
    users.getUserSettings.mockResolvedValue(
      calendar as Awaited<ReturnType<UsersService['getUserSettings']>>,
    );
    await expect(
      api.settings({ token, patch: calendar }),
    ).resolves.toMatchObject(calendar);
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, calendar);
    const markers = {
      calendarShowMood: false,
      calendarEventIconsFutureRange: '7_days',
    };
    users.getUserSettings.mockResolvedValue(
      markers as Awaited<ReturnType<UsersService['getUserSettings']>>,
    );
    await expect(
      api.settings({ token, patch: markers }),
    ).resolves.toMatchObject(markers);
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, markers);
    for (const patch of [
      { calendarShowMood: 'false' },
      { calendarGoalIconsFutureRange: 'week' },
    ]) {
      await expect(api.settings({ token, patch })).rejects.toThrow();
    }
    for (const patch of [
      { dateFormat: 'yyyy' },
      { firstDayOfWeek: 2 },
      { firstDayOfWeek: 'SUNDAY' },
    ]) {
      await expect(api.settings({ token, patch })).rejects.toThrow();
    }
    await expect(
      api.settings({ token, patch: { font: 'unknown' } }),
    ).rejects.toThrow();
    users.getUserSettings.mockResolvedValue({ font: 'OpenSans' } as Awaited<
      ReturnType<UsersService['getUserSettings']>
    >);
    await expect(
      api.settings({ token, patch: { font: 'OpenSans' } }),
    ).resolves.toMatchObject({ owner: user.id, font: 'OpenSans' });
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, {
      font: 'OpenSans',
    });
    await expect(
      api.settings({ token, patch: { lang: 'es' } }),
    ).rejects.toThrow();
    await expect(
      api.settings({ token, patch: { conversationLanguage: 'unknown' } }),
    ).rejects.toThrow();
    for (const patch of [
      { lang: 'pl' },
      { conversationLanguage: 'es' },
      { conversationLanguage: null },
    ]) {
      await api.settings({ token, patch });
      expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, patch);
    }
    preferences.patchForUser.mockResolvedValueOnce({
      prefsJson: DEFAULT_AI_PREFERENCES,
      rowVersion: 2,
      updatedAt: new Date().toISOString(),
    });
    await expect(
      api.settings({
        token,
        patch: {
          toneAndStyle: { field: 'tone', value: 'calm', baseRowVersion: 1 },
        },
      }),
    ).resolves.toMatchObject({ toneAndStyle: { rowVersion: 2 } });
    expect(preferences.patchForUser).toHaveBeenCalledWith(
      user.id,
      { style: { tone: 'calm' } },
      1,
    );
    await expect(
      api.settings({
        token,
        patch: {
          toneAndStyle: {
            field: 'qualityTier',
            value: 'fast',
            baseRowVersion: 2,
          },
        },
      }),
    ).rejects.toThrow();
    const feedDisplay = {
      section: 'calendarCards',
      changes: { collapseWeekOnScroll: false },
    };
    await api.settings({ token, patch: { feedDisplay } });
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, {
      feedDisplay,
    });
    const metricTracking = {
      version: 1,
      activeIds: ['energy'],
      customMetrics: [],
    };
    await expect(
      api.settings({ token, patch: { metricTracking } }),
    ).rejects.toThrow();
    const patch = { metricTracking, metricTrackingBase: null };
    await api.settings({ token, patch });
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, patch);
    const checkinSettings = { version: 1, templates: [] };
    await expect(
      api.settings({ token, patch: { checkinSettings } }),
    ).rejects.toThrow();
    const checkins = { checkinSettings, checkinSettingsBase: null };
    await api.settings({ token, patch: checkins });
    expect(users.updateUserSettings).toHaveBeenCalledWith(user.id, checkins);
  });
  afterAll(() => {
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
    if (oldKey === undefined) delete process.env.WEB_LINK_SERVICE_SECRET;
    else process.env.WEB_LINK_SERVICE_SECRET = oldKey;
  });
  it('issues a separate web device for the same guest and revokes exactly that device', async () => {
    const phone = jwt.sign({
      ...userAccessClaims(user, secret),
      deviceId: 'test-android',
    });
    const peer = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ approved: true }));
    await api.approve('Bearer ' + phone, { id, proof: 'a'.repeat(43) });
    const requestBody = peer.mock.calls[0][1]?.body;
    if (typeof requestBody !== 'string')
      throw new Error('Expected a JSON request');
    const sent = JSON.parse(requestBody) as {
      id: string;
      grant: string;
    };
    await expect(api.exchange({ ...sent, id: 'different' })).rejects.toThrow(
      UnauthorizedException,
    );
    const { token, profile } = await api.exchange(sent);
    const deviceId = jwt.decode<{ deviceId: string }>(token).deviceId;
    expect(token).not.toBe(phone);
    expect(jwt.decode(token)).not.toHaveProperty('id');
    expect(profile).toEqual({ id: user.id, name: user.name });
    expect(sessions.issueTokens).toHaveBeenCalledWith(
      user,
      deviceId,
      null,
      'Nemory Web',
      undefined,
      undefined,
      expect.objectContaining({
        kind: 'web',
        approvedBy: 'test-android',
        approverHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    await expect(api.session({ token })).resolves.toEqual(profile);
    await expect(api.session({ token: phone })).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(api.session({ token: sent.grant })).rejects.toThrow(
      UnauthorizedException,
    );
    const registered = {
      ...user,
      password: 'first-password',
      email: 'guest@example.test',
      emailVerified: false,
      isRegistered: false,
    };
    users.findById.mockResolvedValue(
      registered as Awaited<ReturnType<UsersService['findById']>>,
    );
    users.getUserSettings.mockResolvedValue(
      {} as Awaited<ReturnType<UsersService['getUserSettings']>>,
    );
    expect((await api.settings({ token })).profile.email).toBeNull();
    users.findById.mockResolvedValue({
      ...registered,
      emailVerified: true,
      isRegistered: true,
    } as Awaited<ReturnType<UsersService['findById']>>);
    expect((await api.settings({ token })).profile).toMatchObject({
      email: registered.email,
      isRegistered: true,
    });
    devices.exist.mockResolvedValueOnce(false);
    await expect(api.session({ token })).rejects.toThrow(UnauthorizedException);
    await api.logout({ token });
    expect(devices.delete).toHaveBeenCalledWith({ userId: user.id, deviceId });
    devices.exist.mockResolvedValueOnce(false);
    await expect(api.session({ token })).rejects.toThrow(UnauthorizedException);
    users.findById.mockResolvedValue({
      ...user,
      password: 'new-credential',
    } as Awaited<ReturnType<UsersService['findById']>>);
    await expect(api.exchange(sent)).rejects.toThrow(UnauthorizedException);
    await expect(api.session({ token })).rejects.toThrow(UnauthorizedException);
  });
});
