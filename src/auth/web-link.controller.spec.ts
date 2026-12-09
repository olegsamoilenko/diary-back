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
import { UnauthorizedException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { AiPreferencesService } from '../ai/ai-preferences.service';
import { DEFAULT_AI_PREFERENCES } from '../ai/ai-preferences.defaults';
import { UserSession } from './entities/user-session.entity';
import { UsersService } from '../users/users.service';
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
  const api = new WebLinkAuthController(
    jwt,
    users as unknown as UsersService,
    sessions as unknown as SessionsService,
    devices as unknown as Repository<UserSession>,
    preferences as unknown as AiPreferencesService,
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
