import { HttpStatus } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type ErrorRequestHandler, type Express, json } from 'express';
import { ServerHttpLoggerMiddleware } from './middleware/server-http-logger.middleware';

export function isJsonBodyLimitError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    error.type === 'entity.too.large' &&
    'status' in error &&
    error.status === HttpStatus.PAYLOAD_TOO_LARGE
  );
}

export function configureBodyParsers(app: NestExpressApplication): void {
  // A diagnostic batch can contain a full stack alongside lifecycle events.
  const express: Express = app.getHttpAdapter().getInstance();
  express.post('/logs', json({ limit: '1mb' }));
  // Full period snapshots can exceed Express's default 100 KB JSON body limit.
  app.use('/ai/periodic-analyses', json({ limit: '1mb' }));
  app.use('/ai/dialog-context', json({ limit: '1mb' }));
  express.post(
    ['/ai/generate-embeddings', '/ai/memory-capsules/v2/extract-user-details'],
    json({ limit: '1mb' }),
  );
  // Nest detects jsonParser by name, even when mounted on just one route,
  // and skips its global default. Keep all other JSON endpoints working.
  app.use(json());

  // Rejected bodies skip the Nest route middleware that normally logs responses.
  const serverHttpLogger = app.get(ServerHttpLoggerMiddleware);
  const logBodyLimitError: ErrorRequestHandler = (
    error: unknown,
    req,
    res,
    next,
  ) => {
    if (isJsonBodyLimitError(error)) {
      serverHttpLogger.use(req, res, () => next(error));
      return;
    }
    next(error);
  };
  express.use(logBodyLimitError);
}
