import { describe, expect, it } from '@jest/globals';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { aiServiceConnection } from './provider-connection';
import { getQwenClientOptions } from './utils/qwen-config';

describe('AI provider connection', () => {
  const env = {
    NEMORY_AI_SERVICE_URL: 'http://127.0.0.1:3002/',
    NEMORY_AI_SERVICE_TOKEN: 'service-test-token',
  };

  it('uses the existing connection until the local service is configured', () => {
    expect(aiServiceConnection('openai', {})).toBeUndefined();
  });

  it('routes requests from the installed SDKs using only the service credential', async () => {
    const paths: string[] = [];
    const transport: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      expect(req.headers.get('x-nemory-ai-token')).toBe(
        env.NEMORY_AI_SERVICE_TOKEN,
      );
      paths.push(new URL(req.url).pathname);
      return Response.json({
        input_tokens: 1,
        data: [],
        usage: { total_tokens: 1 },
      });
    };
    const openai = new OpenAI({
      ...aiServiceConnection('openai', env),
      fetch: transport,
    });
    const anthropic = new Anthropic({
      ...aiServiceConnection('anthropic', env),
      authToken: null,
      fetch: transport,
    });
    const qwen = new OpenAI({ ...getQwenClientOptions(env), fetch: transport });
    await openai.embeddings.create({
      model: 'test',
      input: 'test',
      encoding_format: 'float',
    });
    await anthropic.messages.countTokens({
      model: 'test',
      messages: [{ role: 'user', content: 'test' }],
    });
    await qwen.chat.completions.create({ model: 'test', messages: [] });
    expect(paths).toEqual([
      '/internal/providers/openai/v1/embeddings',
      '/internal/providers/anthropic/v1/messages/count_tokens',
      '/internal/providers/qwen/chat/completions',
    ]);
  });

  it('requires a local destination and credentials for the enabled service', () => {
    expect(() =>
      aiServiceConnection('openai', { ...env, NEMORY_AI_SERVICE_TOKEN: '' }),
    ).toThrow();
    expect(() =>
      aiServiceConnection('openai', {
        ...env,
        NEMORY_AI_SERVICE_URL: 'http://example.com',
      }),
    ).toThrow();
    expect(getQwenClientOptions(env)).toMatchObject({
      maxRetries: 0,
      timeout: 600_000,
    });
    expect(() =>
      getQwenClientOptions({ ...env, QWEN_MODEL: 'other' }),
    ).toThrow();
  });
});
