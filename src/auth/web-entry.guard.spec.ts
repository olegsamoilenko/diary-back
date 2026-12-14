import { jest, expect, it } from '@jest/globals';
import { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PlanGuard } from '../ai/guards/plan.guard';
import { AiModel } from '../users/types/settings';
import { WebEntryGuard, validTurn, entryPayload } from './web-entry.guard';
import { WebSettingsGateway } from './web-settings.gateway';
import { resolveWebSession } from './web-link.controller';

jest.mock('./web-link.controller', () => ({
  resolveWebSession: jest.fn(),
  webModel: (model: string) => model,
}));
jest.mock('../ai/gateway/ai.gateway', () => ({ AiGateway: class {} }));
jest.mock('../users/users.service', () => ({ UsersService: class {} }));
jest.mock('../ai/guards/plan.guard', () => ({ PlanGuard: class {} }));

const turn = {
  owner: 7,
  entry: 'demo',
  comment: 'reflection',
  content: 'question',
  messages: [{ role: 'user' as const, text: 'previous' }],
  timeZone: 'Europe/Kyiv',
};

function setup() {
  const users = { findById: jest.fn(async () => ({ id: 7 })) };
  const guard = new WebEntryGuard({} as never, users as never, {} as never);
  const client = {
    data: { owner: 7, deviceId: 'abc' },
    handshake: { headers: {} },
  };
  const ctx = {
    switchToWs: () => ({ getData: () => turn, getClient: () => client }),
  } as unknown as ExecutionContext;
  return { guard, client, ctx };
}

it('checks current browser session before the shared billing guard', async () => {
  expect(
    Reflect.getMetadata(
      GUARDS_METADATA,
      WebSettingsGateway.prototype.continueEntry,
    ),
  ).toEqual([WebEntryGuard, PlanGuard]);
  const { guard, client, ctx } = setup();
  (
    resolveWebSession as jest.Mock<() => Promise<unknown>>
  ).mockResolvedValueOnce({
    where: { userId: 7, deviceId: 'abc' },
  });
  expect(await guard.canActivate(ctx)).toBe(true);
  expect(client).toMatchObject({ user: { id: 7 } });
  expect(await guard.canActivate(ctx)).toBe(false);
});

it('rejects revoked, foreign and replaced sessions', async () => {
  for (const where of [
    null,
    { userId: 1, deviceId: 'abc' },
    { userId: 7, deviceId: 'other' },
  ]) {
    const { guard, ctx } = setup();
    if (where)
      (
        resolveWebSession as jest.Mock<() => Promise<unknown>>
      ).mockResolvedValueOnce({ where });
    else
      (
        resolveWebSession as jest.Mock<() => Promise<unknown>>
      ).mockRejectedValueOnce(new Error());
    expect(await guard.canActivate(ctx)).toBe(false);
  }
});

it('limits the web payload to an entry and a bounded text thread', () => {
  for (const extra of [
    { content: ' ' },
    { entry: 'x'.repeat(120001) },
    { messages: [{ role: 'system', text: 'x' }] },
    { timingTraceId: 'old' },
    { aiModel: 'other' },
    { mediaIds: ['x'] },
    { timeZone: 'unknown' },
  ])
    expect(validTurn({ ...turn, ...extra } as typeof turn)).toBe(false);
  expect(validTurn(turn)).toBe(true);
  const data = entryPayload(turn, AiModel.QWEN_4_MAX, 'uk');
  expect(data).toMatchObject({
    mode: 'dialog',
    aiModel: AiModel.QWEN_4_MAX,
    content: 'question',
    entryContent: { role: 'user', content: 'demo' },
    entryAiComment: { role: 'assistant', content: 'reflection' },
    entryDialogs: [{ role: 'user', content: 'previous' }],
  });
});

it('separates initial reflection from follow-ups', () => {
  expect(validTurn({ ...turn, analysis: true })).toBe(false);
  expect(
    validTurn({
      ...turn,
      analysis: true,
      messages: [],
      entry: '',
      comment: '',
    }),
  ).toBe(true);
});
