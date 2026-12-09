import { expect, it, jest } from '@jest/globals';
import { WsAuthGuard } from './ws-auth.guard';

const cases: [string, boolean, string, boolean][] = [
  ['development', true, 'admin', true],
  ['development', false, 'admin', false],
  ['production', true, 'admin', false],
  ['development', true, 'user', false],
];
it.each(cases)(
  'gates model context for %s, opt-in %s, database role %s',
  async (env, optIn, role, expected) => {
    const oldEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = env;
      const claims = { id: 1, uuid: 'test', role: 'admin' };
      const socket = {
        data: { captureModelContext: true },
        handshake: { auth: { token: 'jwt', captureModelContext: optIn } },
      };
      const guard = new WsAuthGuard(
        { verify: () => claims } as never,
        {
          findById: jest.fn(async () => ({
            id: 1,
            uuid: 'test',
            role,
            password: null,
          })),
        } as never,
      );
      expect(
        await guard.canActivate({
          switchToWs: () => ({ getClient: () => socket }),
        } as never),
      ).toBe(true);
      expect(socket.data.captureModelContext).toBe(expected);
    } finally {
      process.env.NODE_ENV = oldEnv;
    }
  },
);
