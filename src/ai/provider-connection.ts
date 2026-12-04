import { ServiceUnavailableException } from '@nestjs/common';

export function aiServiceConnection(
  provider: 'openai' | 'anthropic' | 'qwen',
  env: NodeJS.ProcessEnv = process.env,
) {
  const origin = env.NEMORY_AI_SERVICE_URL;
  if (!origin) return undefined;
  const token = env.NEMORY_AI_SERVICE_TOKEN;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(origin) || !token)
    throw new ServiceUnavailableException(
      'Invalid local AI service configuration',
    );
  const suffix = provider === 'openai' ? 'openai/v1' : provider;
  return {
    baseURL: `${origin.replace(/\/$/, '')}/internal/providers/${suffix}`,
    apiKey: 'internal-service',
    defaultHeaders: { 'x-nemory-ai-token': token },
  };
}
