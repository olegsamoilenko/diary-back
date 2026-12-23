import { jest, expect, it } from '@jest/globals';
import { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PlanGuard } from '../ai/guards/plan.guard';
import { AiModel } from '../users/types/settings';
import { WebEntryGuard, validTurn, entryPayload } from './web-entry.guard';
import { WebSettingsGateway } from './web-settings.gateway';
import { resolveWebSession } from './web-link.controller';

jest.mock('../forum/services/forum-topics.service', () => ({
  ForumTopicsService: class {},
}));
jest.mock('../forum/services/forum-categories.service', () => ({
  ForumCategoriesService: class {},
}));
jest.mock('./web-link.controller', () => ({
  resolveWebSession: jest.fn(),
  webModel: (model: string) => model,
}));
jest.mock('../ai/gateway/ai.gateway', () => ({ AiGateway: class {} }));
jest.mock('../users/users.service', () => ({ UsersService: class {} }));
jest.mock('../ai/guards/plan.guard', () => ({
  PlanGuard: class {},
  EmbeddingIndexRoute: () =>
    jest
      .requireActual<typeof import('@nestjs/common')>('@nestjs/common')
      .SetMetadata('testIndex', true),
  isCoveredJournalIndex: () => false,
  AiCreditCycleId: (field: string) =>
    jest
      .requireActual<typeof import('@nestjs/common')>('@nestjs/common')
      .SetMetadata('testCycleField', field),
}));

const turn = {
  owner: 7,
  entry: 'demo',
  comment: 'reflection',
  content: 'question',
  messages: [{ role: 'user' as const, text: 'previous' }],
  timeZone: 'Europe/Kyiv',
};

it('limits index admission to the authenticated journal indexing handler', () => {
  const route = WebSettingsGateway.prototype.journalIndex;
  expect(Reflect.getMetadata('testIndex', route)).toBe(true);
  expect(Reflect.getMetadata('__guards__', route)).toEqual([
    WebEntryGuard,
    PlanGuard,
  ]);
  expect(
    Reflect.getMetadata('testIndex', WebSettingsGateway.prototype.sealQuery),
  ).toBeUndefined();
});

it('requires the web session and shared plan guard for period generation', async () => {
  expect(
    Reflect.getMetadata(
      'testCycleField',
      WebSettingsGateway.prototype.generatePeriod,
    ),
  ).toBe('requestId');
  const handler = WebSettingsGateway.prototype.generatePeriod;
  expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
    WebEntryGuard,
    PlanGuard,
  ]);
  const { guard, client } = setup();
  const context = (expectedUserId: number) =>
    ({
      getHandler: () => handler,
      switchToWs: () => ({
        getClient: () => client,
        getData: () => ({ expectedUserId }),
      }),
    }) as unknown as ExecutionContext;
  await expect(guard.canActivate(context(8))).resolves.toBe(false);
  (
    resolveWebSession as jest.Mock<() => Promise<unknown>>
  ).mockResolvedValueOnce({ where: { userId: 7, deviceId: 'abc' } });
  await expect(guard.canActivate(context(7))).resolves.toBe(true);
  await expect(guard.canActivate(context(7))).resolves.toBe(false);
});
it('only permits checkin mode on initial AI requests', () => {
  expect(validTurn({ ...turn, checkin: true })).toBe(false);
  expect(
    validTurn({
      ...turn,
      checkin: true,
      analysis: true,
      entry: '',
      comment: '',
      messages: [],
    }),
  ).toBe(true);
});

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

it('scopes forum reads to the current paired device and returns only public fields', async () => {
  const session = resolveWebSession as jest.Mock<() => Promise<unknown>>;
  const getTopics = jest.fn(async () => ({
    items: [
      {
        title: 'Title',
        author: { email: 'private' },
        authorProfile: { username: 'Name', userId: 7 },
      },
    ],
    hasMore: false,
  }));
  const deps = {
    topics: { getTopics },
    forum: {
      getUnreadSummary: async () => ({
        unreadCountsByTopicId: {},
        newByTopicId: {},
      }),
    },
    categories: { findAllActive: async () => [] },
  };
  const client = {
    data: { deviceId: 'abc', owner: 7 },
    handshake: { headers: {} },
  } as unknown as Parameters<WebSettingsGateway['forumTopics']>[1];
  const query = {
    page: 1,
    showTopics: 'all',
    sort: 'latestUpdates',
    category: 'all',
    owner: 99,
  };
  const read = () =>
    WebSettingsGateway.prototype.forumTopics.call(deps, query, client);
  session.mockResolvedValueOnce({
    profile: { id: 7 },
    where: { deviceId: 'other' },
  });
  expect(await read()).toEqual({ error: true });
  expect(getTopics).not.toHaveBeenCalled();
  session.mockResolvedValueOnce({
    profile: { id: 7 },
    where: { deviceId: 'abc' },
  });
  const result = await read();
  expect(getTopics).toHaveBeenCalledWith(
    expect.objectContaining({ userId: 7 }),
  );
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    items: [
      {
        title: 'Title',
        username: 'Name',
        unreadCount: 0,
        unknown: true,
        isNew: false,
      },
    ],
    categories: [],
    hasMore: false,
  });
  const active = [{ id: 'a' }, { id: 'b' }];
  const multi = (category: string[]) => {
    session.mockResolvedValueOnce({
      profile: { id: 7 },
      where: { deviceId: 'abc' },
    });
    return WebSettingsGateway.prototype.forumTopics.call(
      { ...deps, categories: { findAllActive: async () => active } },
      { ...query, category },
      client,
    );
  };
  await multi(['a', 'b']);
  expect(getTopics).toHaveBeenLastCalledWith(
    expect.objectContaining({ categories: ['a', 'b'] }),
  );
  expect(await multi(['a', 'unknown'])).toEqual({ error: true });
  expect(getTopics).toHaveBeenCalledTimes(2);
});

it('accepts frozen evidence only as data and preserves check-in mode', () => {
  const input = {
    ...turn,
    snapshot: {
      type: 'checkin' as const,
      source: turn.entry,
      evidence: ['[MY_JOURNEY] example'],
    },
  };
  expect(validTurn(input)).toBe(true);
  const result = entryPayload(input, AiModel.QWEN_4_MAX, 'uk');
  expect(result.mode).toBe('checkin_dialog');
  expect(result.prompt).toEqual([
    { role: 'user', content: '[MY_JOURNEY] example' },
  ]);
  expect(validTurn({ ...input, entry: 'different' })).toBe(false);
  expect(
    validTurn({
      ...input,
      snapshot: { ...input.snapshot, evidence: [{} as string] },
    }),
  ).toBe(false);
});
