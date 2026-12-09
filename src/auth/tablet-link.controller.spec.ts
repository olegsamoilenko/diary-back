import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type JwtService } from '@nestjs/jwt';
import { TabletLinkController } from './tablet-link.controller';
import { type SessionsService } from './sessions.service';
import { type UsersService } from '../users/users.service';
import { userAccessClaims } from './user-access-claims';

describe('native device pairing', () => {
  const before = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'local-test-signing-key';
  });
  afterAll(() => {
    if (before === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = before;
  });
  function fixture() {
    const user = {
      id: 9,
      uuid: 'owner-uuid',
      name: 'N',
      password: 'test-hash',
      role: 'user',
    };
    const users = {
      findById: jest.fn(async () => user),
      getUserSettings: jest.fn(async () => ({ lang: 'uk' })),
    };
    const sessions = {
      journalSession: jest.fn(async () => 'test-android'),
      issueTokens: jest.fn(async (_user: unknown, deviceId: string) => ({
        accessToken: 'test-access',
        refreshToken: 'test-refresh',
        deviceId,
      })),
    };
    const jwt = {
      decode: () => ({
        ...userAccessClaims(user, process.env.JWT_SECRET!),
        deviceId: 'test-android',
      }),
    };
    const server = new TabletLinkController(
      users as unknown as UsersService,
      sessions as unknown as SessionsService,
      jwt as unknown as JwtService,
    );
    const body = {
      secret: randomBytes(32).toString('base64url'),
      recipient: randomBytes(32).toString('base64url'),
      signingKey: randomBytes(32).toString('base64'),
      deviceProof: randomBytes(32).toString('base64url'),
      expires: Date.now() + 60000,
    };
    const id = createHash('sha256')
      .update(
        JSON.stringify([
          'nemory-native-v1',
          body.secret,
          body.recipient,
          body.signingKey,
          body.expires,
        ]),
      )
      .digest('hex');
    return {
      server,
      body,
      sessions,
      user,
      qr: {
        proof: randomBytes(32).toString('base64url'),
        id,
        recipient: body.recipient,
        expires: body.expires,
        owner: user.id,
      },
    };
  }
  it('issues a separate device session only after approval, with retry-safe exchange', async () => {
    const { server, body, qr, sessions } = fixture();
    expect(await server.claim(body)).toEqual({ status: 'waiting' });
    await server.approve('Bearer verified-token', qr);
    expect(
      await server.claim({
        ...body,
        secret: randomBytes(32).toString('base64url'),
      }),
    ).toEqual({ status: 'waiting' });
    expect(
      await server.claim({
        ...body,
        signingKey: randomBytes(32).toString('base64'),
      }),
    ).toEqual({ status: 'waiting' });
    const [first, retry] = await Promise.all([
      server.claim(body),
      server.claim(body),
    ]);
    expect(first).toEqual(retry);
    expect(first).toMatchObject({
      status: 'connected',
      user: { id: 9 },
      settings: { lang: 'uk' },
    });
    expect(first).not.toHaveProperty('user.password');
    expect(sessions.issueTokens).toHaveBeenCalledTimes(1);
    expect(sessions.issueTokens).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      body.signingKey,
      'Nemory mobile',
      undefined,
      undefined,
      expect.objectContaining({
        kind: 'android',
        approvedBy: 'test-android',
        memberHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(sessions.issueTokens.mock.calls[0][1]).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('checks expiry, the original recipient, and the current owner credentials', async () => {
    const { server, body, qr, user, sessions } = fixture();
    await expect(
      server.approve('Bearer token', { ...qr, expires: Date.now() - 1 }),
    ).rejects.toMatchObject({ status: 410 });
    await server.approve('Bearer token', qr);
    await expect(
      server.approve('Bearer token', {
        ...qr,
        recipient: randomBytes(32).toString('base64url'),
      }),
    ).rejects.toMatchObject({ status: 409 });
    user.password = 'changed';
    await expect(server.claim(body)).rejects.toMatchObject({ status: 401 });
    expect(sessions.issueTokens).not.toHaveBeenCalled();
  });

  it('binds a registered receiver to its own account through approval and claim', async () => {
    const { server, body, qr, sessions, user } = fixture();
    function commitment(account: number) {
      return (
        `r${account}-` +
        createHash('sha256')
          .update(
            JSON.stringify([
              'nemory-native-v1',
              body.secret,
              body.recipient,
              body.signingKey,
              body.expires,
              account,
            ]),
          )
          .digest('hex')
      );
    }
    await expect(
      server.approve('Bearer token', { ...qr, id: commitment(10) }),
    ).rejects.toMatchObject({ status: 403 });
    expect(sessions.journalSession).not.toHaveBeenCalled();
    await server.approve('Bearer token', { ...qr, id: commitment(user.id) });
    expect(await server.claim(body)).toEqual({ status: 'waiting' });
    expect(await server.claim({ ...body, account: 10 })).toEqual({
      status: 'waiting',
    });
    expect(sessions.issueTokens).not.toHaveBeenCalled();
    expect(await server.claim({ ...body, account: user.id })).toMatchObject({
      status: 'connected',
      user: { id: user.id },
    });
  });
});
