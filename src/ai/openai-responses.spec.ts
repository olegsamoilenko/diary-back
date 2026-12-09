import { toResponsesRequest } from './utils/openai-responses';
import { ConversationService } from './conversation/conversation.service';
import type { ConversationDto } from './conversation/conversation.dto';
import { describe, expect, it, jest } from '@jest/globals';
import { AiService, AiResponseRequest } from './ai.service';
import { AiModel } from '../users/types';
import { AiProvider, MODEL_REGISTRY } from './types/providers';
import {
  redactMediaDebug,
  formatAiRequestDebug,
  summarizeAiCacheRequest,
  aiProviderCacheMetadata,
} from './utils/ai-request-debug';

jest.mock('./entry-flow-debug', () => ({ scheduleServerDebugTask: jest.fn() }));
jest.mock('../logs/context-audit', () => ({ writeContextAudit: jest.fn() }));

const image = { base64: 'AAAA', width: 512, height: 512, label: 'Photo 1' };
function finalResponse(status = 'completed') {
  return {
    id: 'resp_test',
    status,
    model: 'gpt-6.1-terra',
    incomplete_details:
      status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Answer' }],
      },
    ],
    usage: {
      input_tokens: 3000,
      output_tokens: 100,
      total_tokens: 3100,
      input_tokens_details: { cached_tokens: 1500, cache_write_tokens: 500 },
      output_tokens_details: { reasoning_tokens: 40 },
    },
  };
}
function fixture({
  images = true,
  streaming = true,
  model = AiModel.GPT_6_1_TERRA,
} = {}) {
  const service: any = Object.create(AiService.prototype);
  type CreateCompletion = (payload: any, options?: any) => Promise<any>;
  const create = jest.fn<CreateCompletion>(async (payload: any) => {
    if (!payload.stream) return finalResponse();
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: 'Answer' };
      yield { type: 'response.completed', response: finalResponse() };
    })();
  });
  const chat = jest.fn<CreateCompletion>(async () => {
    const value = {
      choices: [
        {
          message: { content: 'Answer' },
          delta: { content: 'Answer' },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 3000,
        completion_tokens: 100,
        total_tokens: 3100,
      },
    };
    return streaming
      ? (async function* () {
          yield value;
        })()
      : value;
  });
  const persist = jest.fn<any>(async () => {});
  Object.assign(service, {
    openai: { responses: { create }, chat: { completions: { create: chat } } },
    getQwenClient: () => ({ chat: { completions: { create: chat } } }),
    mediaAnalysis: {
      resolveMessages: async (
        _user: unknown,
        _model: unknown,
        messages: any[],
        _transcriber: unknown,
        _signal: unknown,
        options: any,
      ) => {
        await options.beforePaidWork({
          inputTokens: images ? 300 : 0,
          transcriptionCredits: 0,
        });
        return messages.map((m) => ({
          ...m,
          ...(images && m.mediaIds?.length ? { images: [image] } : {}),
        }));
      },
    },
    subscriptionUsageService: {
      assertRequestAffordable: jest.fn(async () => {}),
      getEffectiveAiBasePlanId: jest.fn(async () => null),
    },
    persistAiUsage: persist,
    aiErrorReporter: { report: jest.fn() },
    logger: { log: jest.fn() },
    countOpenAiTokens: () => 3000,
    countStringTokens: () => 5,
  });
  const onToken = jest.fn();
  const request: AiResponseRequest = {
    userId: 1,
    mode: 'entry',
    model,
    messages: [
      { role: 'system', content: 'Common' },
      { role: 'user', content: 'Context' },
      {
        role: 'user',
        content: 'Entry',
        ...(images ? { mediaIds: ['test-owned-image'] } : {}),
      },
    ],
    cache: { key: 'same-key', openAiPrefix: 'Common', messageIndexes: [1] },
    response: { format: 'text', stream: streaming },
    onToken,
    accounting: { operation: 'test', cycleComplete: true },
  };
  return { service, request, create, chat, persist, onToken };
}

describe('OpenAI image Responses comparison adapter', () => {
  it.each([true, false])(
    'uses Responses for images, with shared accounting (stream=%s)',
    async (streaming) => {
      const f = fixture({ streaming });
      f.request.response.format = 'json';
      const result = await f.service.executeResponse(f.request);
      expect(f.chat).not.toHaveBeenCalled();
      expect(f.create).toHaveBeenCalledTimes(1);
      const payload = f.create.mock.calls[0][0];
      expect(payload).toMatchObject({
        store: false,
        service_tier: 'default',
        reasoning: { effort: 'medium' },
        max_output_tokens: 2048,
        text: { format: { type: 'json_object' } },
        prompt_cache_key: 'same-key',
        prompt_cache_options: { mode: 'explicit' },
      });
      expect(payload).not.toHaveProperty('messages');
      expect(payload.input[0].content[0]).toMatchObject({
        type: 'input_text',
        text: 'Common',
        prompt_cache_breakpoint: { mode: 'explicit' },
      });
      expect(payload.input[1].content[0].prompt_cache_breakpoint).toEqual({
        mode: 'explicit',
      });
      expect(payload.input[2].content.at(-1)).toEqual({
        type: 'input_image',
        image_url: 'data:image/jpeg;base64,AAAA',
        detail: 'high',
      });
      expect(result).toMatchObject({
        inputTokens: 3000,
        outputTokens: 100,
        cachedInputTokens: 1500,
        cacheWriteInputTokens: 500,
        estimated: false,
        finishReason: 'stop',
      });
      expect(f.persist).toHaveBeenCalledWith(
        expect.objectContaining({
          inputTokens: 3000,
          outputTokens: 100,
          cachedInputTokens: 1500,
          cacheWriteInputTokens: 500,
        }),
      );
    },
  );
  it('moves assistant cache boundaries to the following input without changing dialogue text or roles', async () => {
    const f = fixture();
    f.request.mode = 'dialog';
    f.request.messages.push(
      { role: 'assistant', content: 'Original answer' },
      { role: 'user', content: 'Question' },
    );
    f.request.cache!.messageIndexes = [1, 3];
    await f.service.executeResponse(f.request);
    expect(f.create.mock.calls[0][0].input[3]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: 'Original answer',
          annotations: [],
        },
      ],
    });
    expect(f.create.mock.calls[0][0].input[4]).toEqual({
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: 'Question',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ],
    });
    expect(f.onToken).toHaveBeenCalledWith('Answer');
  });
  it.each([true, false])(
    'keeps text-only requests on Chat Completions (stream=%s)',
    async (streaming) => {
      const f = fixture({ images: false, streaming });
      await f.service.executeResponse(f.request);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.chat).toHaveBeenCalledTimes(1);
    },
  );
  it('does not route Qwen images to OpenAI', async () => {
    expect(MODEL_REGISTRY[AiModel.QWEN_4_MAX].provider).toBe(AiProvider.QWEN);
    const f = fixture({ model: AiModel.QWEN_4_MAX });
    await f.service.executeResponse(f.request);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.chat).toHaveBeenCalledTimes(1);
  });
  it('maps output exhaustion to the existing length contract', async () => {
    const f = fixture({ streaming: false });
    f.create.mockResolvedValue(finalResponse('incomplete'));
    expect(await f.service.executeResponse(f.request)).toMatchObject({
      finishReason: 'length',
    });
  });
  it('does not retry on another endpoint after a provider failure', async () => {
    const f = fixture();
    f.create.mockImplementation(async () =>
      (async function* () {
        yield {
          type: 'response.failed',
          response: { error: { message: 'Provider failure' } },
        };
      })(),
    );
    await expect(f.service.executeResponse(f.request)).rejects.toThrow(
      'Provider failure',
    );
    expect(f.chat).not.toHaveBeenCalled();
    expect(f.persist).not.toHaveBeenCalled();
  });
  it('charges an interrupted stream through the existing estimated-usage path, then aborts', async () => {
    const f = fixture();
    const controller = new AbortController();
    f.request.runtime = { signal: controller.signal, outputLimit: 2048 };
    f.create.mockImplementation(async () =>
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'Partial' };
        controller.abort();
        throw new Error('aborted');
      })(),
    );
    await expect(f.service.executeResponse(f.request)).rejects.toThrow();
    expect(f.persist).toHaveBeenCalledWith(
      expect.objectContaining({ finishReason: 'cancelled', estimated: true }),
    );
    expect(f.create.mock.calls[0][1]).toMatchObject({
      signal: controller.signal,
      maxRetries: 0,
    });
    expect(f.chat).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'charges cancelled reasoning-only responses only with provider usage and alerts (provider usage=%s)',
    async (withUsage) => {
      const f = fixture({ images: false, model: AiModel.QWEN_4_MAX });
      const controller = new AbortController();
      f.request.runtime = { signal: controller.signal, outputLimit: 2048 };
      f.chat.mockImplementation(async () =>
        (async function* () {
          yield {
            choices: [
              { delta: { reasoning_content: 'Internal thinking only' } },
            ],
          };
          if (withUsage)
            yield {
              choices: [],
              usage: {
                prompt_tokens: 3000,
                completion_tokens: 50,
                total_tokens: 3050,
              },
            };
          controller.abort();
          throw new Error('aborted');
        })(),
      );
      await expect(f.service.executeResponse(f.request)).rejects.toThrow(
        /abort/i,
      );
      expect(f.persist).toHaveBeenCalledTimes(withUsage ? 1 : 0);
      expect(f.service.aiErrorReporter.report).toHaveBeenCalledTimes(
        withUsage ? 1 : 0,
      );
      if (withUsage)
        expect(f.service.aiErrorReporter.report).toHaveBeenCalledWith(
          expect.objectContaining({
            code: 'AI_USAGE_WITHOUT_ANSWER',
            userId: 1,
            meta: expect.objectContaining({
              inputTokens: 3000,
              outputTokens: 50,
              aborted: true,
            }),
          }),
        );
      expect(f.onToken).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['shortText', '{"shortText":"', false],
    ['shortText', '{"shortText":" ","tags":[]}', false],
    ['shortText', '{"shortText":"Short', true],
    ['shortText', '{"fullText":"Full', true],
    ['text', '{"capsule":"Internal summary","text":"', false],
    ['text', '{"text":"Report', true],
  ])(
    'bills interrupted structured %s only when answer text exists: %s',
    async (textField, content, charged) => {
      const f = fixture({ images: false });
      const controller = new AbortController();
      f.request.response = {
        format: 'json',
        stream: true,
        textField,
      };
      f.request.runtime = { signal: controller.signal, outputLimit: 2048 };
      f.chat.mockImplementation(async () =>
        (async function* () {
          yield { choices: [{ delta: { content } }] };
          controller.abort();
          throw new Error('aborted');
        })(),
      );
      await expect(f.service.executeResponse(f.request)).rejects.toThrow(
        /abort/i,
      );
      expect(f.persist).toHaveBeenCalledTimes(charged ? 1 : 0);
    },
  );
  it.each(['', 'Answer'])(
    'completed response without usage bills only nonempty answer: %s',
    async (content) => {
      const f = fixture({ images: false });
      f.chat.mockImplementation(async () =>
        (async function* () {
          yield { choices: [{ delta: { content }, finish_reason: 'stop' }] };
        })(),
      );
      const result = await f.service.executeResponse(f.request);
      if (content) {
        expect(f.persist).toHaveBeenCalledWith(
          expect.objectContaining({ estimated: true }),
        );
        expect(result.credits).toBeGreaterThan(0);
      } else {
        expect(f.persist).not.toHaveBeenCalled();
        expect(result.credits).toBe(0);
      }
    },
  );
  it.each([
    { content: '', refusal: null, textReceived: false, refusalReceived: false },
    { content: ' ', refusal: null, textReceived: true, refusalReceived: false },
    {
      content: '',
      refusal: 'PRIVATE_REFUSAL',
      textReceived: false,
      refusalReceived: true,
    },
  ])(
    'reports empty chat completion signals after accounting: %j',
    async ({ content, refusal, textReceived, refusalReceived }) => {
      const f = fixture({ images: false });
      f.request.accounting.traceId = 'empty-paid-answer';
      f.chat.mockImplementation(async () =>
        (async function* () {
          yield {
            choices: [{ delta: { content, refusal }, finish_reason: 'stop' }],
          };
          yield {
            choices: [],
            usage: {
              prompt_tokens: 3000,
              completion_tokens: 50,
              total_tokens: 3050,
            },
          };
        })(),
      );
      const result = await f.service.executeResponse(f.request);
      expect(result.credits).toBeGreaterThan(0);
      expect(f.persist).toHaveBeenCalledTimes(1);
      expect(f.service.aiErrorReporter.report).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'empty-paid-answer',
          code: 'AI_USAGE_WITHOUT_ANSWER',
          meta: expect.objectContaining({
            chargedCredits: result.credits,
            aborted: false,
            finishReason: 'stop',
            textReceived,
            refusalReceived,
          }),
        }),
      );
      f.service.aiErrorReporter.report.mockClear();
      f.persist.mockRejectedValueOnce(new Error('Accounting unavailable'));
      await expect(f.service.executeResponse(f.request)).rejects.toThrow(
        'Accounting unavailable',
      );
      expect(f.service.aiErrorReporter.report).not.toHaveBeenCalled();
    },
  );
  it('retains Responses refusal and text signals when the final event has no answer', async () => {
    const f = fixture();
    f.create.mockImplementation(async () =>
      (async function* () {
        yield { type: 'response.refusal.delta', delta: 'PRIVATE_REFUSAL' };
        yield {
          type: 'response.completed',
          response: {
            ...finalResponse(),
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: ' ' }],
              },
            ],
          },
        };
      })(),
    );
    await f.service.executeResponse(f.request);
    expect(f.service.aiErrorReporter.report).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          finishReason: 'stop',
          textReceived: true,
          refusalReceived: true,
        }),
      }),
    );
  });
  it('logs Responses input and usage without base64 and preserves missing write counters', async () => {
    const f = fixture();
    await f.service.executeResponse(f.request);
    const payload = f.create.mock.calls[0][0];
    const safe = redactMediaDebug(payload) as object;
    expect(JSON.stringify(safe)).not.toContain('base64,AAAA');
    expect(formatAiRequestDebug({ mode: 'entry', payload: safe })).toContain(
      'Entry',
    );
    expect(summarizeAiCacheRequest(payload).messages).toHaveLength(3);
    expect(
      aiProviderCacheMetadata(finalResponse()).cacheFields.cache_write_tokens,
    ).toEqual({ reported: true, value: 500 });
    expect(
      aiProviderCacheMetadata({
        usage: { input_tokens_details: { cached_tokens: 0 } },
      }).cacheFields.cache_write_tokens.reported,
    ).toBe(false);
  });
});

describe('uncapped main response transport', () => {
  it('does not restore an output cap when mapping chat requests with media to Responses', () => {
    const request = toResponsesRequest({
      model: 'gpt-6.1-terra',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Explain this' }] },
      ],
      stream: true,
    });
    expect(request).not.toHaveProperty('max_output_tokens');
  });
});

describe('standalone Terra conversation cache boundaries', () => {
  it.each([
    { memory: true, images: false },
    { memory: false, images: false },
    { memory: true, images: true },
  ])(
    'preserves cacheable input across seven turns (memory=$memory, images=$images)',
    async ({ memory, images }) => {
      const f = fixture({ images });
      f.service.getStylesBlock = async () => '';
      const conversation = new ConversationService(
        f.service,
        {
          findById: async () => ({ settings: { aiModel: f.request.model } }),
        } as never,
        { claimExecution: async () => true } as never,
        f.service.subscriptionUsageService,
      );
      const history: ConversationDto['history'] = [];
      for (let turn = 1; turn <= 7; turn++) {
        const question = `Question ${turn}`;
        const createdAt = `2026-12-07T10:0${turn}:00Z`;
        const mediaIds = images ? [`image-${turn}`] : undefined;
        await conversation.reply(
          1,
          {
            expectedUserId: 1,
            conversationId: 'chat',
            requestId: `request-${turn}`,
            question,
            createdAt,
            mediaIds,
            timezone: 'UTC',
            history,
            omittedTurns: 0,
            plannerCreationSupported: true,
            plannerCreationVersion: 2,
            plannerChangesSupported: true,
            plannerChatActions: true,
            ...(memory && {
              journalMemoryEnabled: true,
              journalMemoryContext: 'Saved snapshot',
            }),
          },
          { signal: new AbortController().signal, onText: f.onToken },
        );
        history.push({ question, createdAt, mediaIds, answer: 'Answer' });
      }
      const calls = images ? f.create.mock.calls : f.chat.mock.calls;
      expect(calls).toHaveLength(7);
      const [, second, third] = calls.map(([payload]) => payload);
      const secondMessages = images ? second.input : second.messages;
      const thirdMessages = images ? third.input : third.messages;
      const end = secondMessages.findIndex((message: { content: unknown }) =>
        JSON.stringify(message.content).includes('Question 2'),
      );
      expect(end).toBeGreaterThan(0);
      expect(secondMessages[end].role).toBe('user');
      expect(secondMessages[end].content.at(-1)).toMatchObject({
        prompt_cache_breakpoint: { mode: 'explicit' },
      });
      expect(secondMessages[end + 1].content).toContain(
        'The supplied history is the complete conversation so far.',
      );
      expect(third.prompt_cache_key).toBe(second.prompt_cache_key);
      expect(thirdMessages.slice(0, end + 1)).toEqual(
        secondMessages.slice(0, end + 1),
      );
      const markers = calls.map(([payload]) => {
        const messages = images ? payload.input : payload.messages;
        const boundary = messages.findLastIndex((m: { content: unknown }) =>
          JSON.stringify(m.content).includes('prompt_cache_breakpoint'),
        );
        expect(JSON.stringify(messages.slice(0, boundary + 1))).not.toContain(
          '[[NEMORY_CREATE:',
        );
        const matches = JSON.stringify(messages.slice(boundary + 1)).match(
          /\[\[NEMORY_CREATE:\d+\]\]/g,
        );
        expect(matches).toHaveLength(1);
        return matches![0];
      });
      expect(new Set(markers).size).toBe(calls.length);
      for (let i = 1; i < calls.length - 1; i++) {
        const previous = calls[i][0];
        const next = calls[i + 1][0];
        const messages = images ? previous.input : previous.messages;
        const boundary = messages.findLastIndex(
          (message: { content: unknown }) =>
            JSON.stringify(message.content).includes(
              '"prompt_cache_breakpoint"',
            ),
        );
        expect(boundary).toBeGreaterThan(0);
        expect(JSON.stringify(messages[boundary])).toContain(
          `Question ${i + 1}`,
        );
        const prefix = (payload: object) =>
          summarizeAiCacheRequest(payload)
            .messages.slice(0, boundary + 1)
            .map(({ contentHash }) => contentHash);
        expect(next.prompt_cache_key).toBe(previous.prompt_cache_key);
        expect(prefix(next)).toEqual(prefix(previous));
      }
    },
  );
});

describe('journal follow-up cache boundaries with a source photo', () => {
  it('carries the marked question into the next turn before its changed task', () => {
    const source = {
      role: 'user',
      content: [
        { type: 'text', text: 'Saved journal entry' },
        {
          type: 'image_url',
          image_url: { url: 'data:image/jpeg;base64,AA==' },
        },
      ],
    } as const;
    const reflection = {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'Original reflection',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ],
    } as const;
    const question = { role: 'user', content: 'First question' } as const;
    const task = (marker: string) => ({
      role: 'user' as const,
      content: `[RESPONSE_TASK]\n[[NEMORY_CREATE:${marker}]]\n[/RESPONSE_TASK]`,
    });
    const history = [
      { ...source, content: [...source.content] },
      { ...reflection, content: [...reflection.content] },
    ];
    const first = toResponsesRequest(
      {
        model: 'gpt-6.1-terra',
        messages: [...history, task('1'), question],
      },
      true,
    );
    const second = toResponsesRequest(
      {
        model: 'gpt-6.1-terra',
        messages: [
          ...history,
          question,
          { role: 'assistant', content: 'First answer' },
          task('2'),
          { role: 'user', content: 'Second question' },
        ],
      },
      true,
    );
    const firstInput = first.input as unknown[];
    expect(firstInput.at(-2)).toEqual({
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: question.content,
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ],
    });
    expect(firstInput.at(-1)).toEqual(task('1'));
    expect((second.input as unknown[]).slice(0, 3)).toEqual(
      firstInput.slice(0, 3),
    );
    expect((second.input as unknown[]).at(-1)).toEqual(task('2'));
  });
});
