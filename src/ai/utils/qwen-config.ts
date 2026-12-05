import { ServiceUnavailableException } from '@nestjs/common';
import type { ClientOptions } from 'openai';
import { aiServiceConnection } from '../provider-connection';

/** Qwen is connected through the Singapore International deployment. */
export function getQwenClientOptions(
  env: NodeJS.ProcessEnv = process.env,
): ClientOptions {
  const apiKey = env.DASHSCOPE_API_KEY?.trim();
  const baseURL = env.QWEN_BASE_URL?.trim().replace(/\/$/, '');
  const model = env.QWEN_MODEL?.trim() || 'qwen4-max';
  const supportedModel = model === 'qwen4-max' || model === 'qwen3.8-max';
  const local = aiServiceConnection('qwen', env);
  if (local && supportedModel)
    return { ...local, timeout: 600_000, maxRetries: 0 };
  if (local)
    throw new ServiceUnavailableException(
      'Qwen requires QWEN_MODEL=qwen4-max (or legacy qwen3.8-max).',
    );
  if (!apiKey || !baseURL) {
    throw new ServiceUnavailableException(
      'Qwen is not configured. Set DASHSCOPE_API_KEY and QWEN_BASE_URL on the server.',
    );
  }
  if (
    !/^https:\/\/[a-z0-9-]+\.ap-southeast-1\.maas\.aliyuncs\.com\/compatible-mode\/v1$/.test(
      baseURL,
    ) ||
    !supportedModel
  ) {
    throw new ServiceUnavailableException(
      'Qwen requires a Singapore OpenAI-compatible endpoint and QWEN_MODEL=qwen4-max (or legacy qwen3.8-max).',
    );
  }
  return { apiKey, baseURL, timeout: 600_000, maxRetries: 0 };
}
