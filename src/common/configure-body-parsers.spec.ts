import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { Body, Controller, Module, Post } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  AiErrorReporterService,
  shouldReportAiHttpError,
} from '../ai-errors/ai-error-reporter.service';
import { Log } from '../logs/entities/log.entity';
import { ServerHttpLog } from '../logs/entities/server-http-logs.entity';
import { LogsService } from '../logs/logs.service';
import { configureBodyParsers } from './configure-body-parsers';
import { CaptureErrorFilter } from './filters/capture-error.filter';
import { requestIdMiddleware } from './middleware/request-id.middleware';
import { ServerHttpLoggerMiddleware } from './middleware/server-http-logger.middleware';

const memoryRoutes = [
  '/ai/generate-embeddings',
  '/ai/memory-capsules/v2/extract-user-details',
];
const saveServerLog = jest.fn(async (row: Partial<ServerHttpLog>) => ({
  ...row,
  id: '1',
}));
const reportAiError = jest.fn();

@Controller()
class BodyProbeController {
  @Post([
    'logs',
    'sessions/refresh',
    'auth/sign-in-with-google',
    'ai/periodic-analyses',
    'ai/dialog-context/compress',
    ...memoryRoutes,
  ])
  echo(@Body() body: Record<string, unknown> | undefined) {
    return { body: body ?? null };
  }
}

@Module({
  controllers: [BodyProbeController],
  providers: [
    LogsService,
    ServerHttpLoggerMiddleware,
    { provide: APP_FILTER, useClass: CaptureErrorFilter },
    {
      provide: AiErrorReporterService,
      useValue: {
        shouldReportHttpError: shouldReportAiHttpError,
        report: reportAiError,
      },
    },
    { provide: getRepositoryToken(Log), useValue: {} },
    {
      provide: getRepositoryToken(ServerHttpLog),
      useValue: {
        create: (row: Partial<ServerHttpLog>) => row,
        save: saveServerLog,
      },
    },
  ],
})
class BodyProbeModule {}

describe('HTTP body parsers', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(BodyProbeModule, {
      logger: false,
    });
    app.use(requestIdMiddleware);
    configureBodyParsers(app);
    await app.init();
  });

  beforeEach(() => {
    saveServerLog.mockClear();
    reportAiError.mockClear();
  });

  it('accepts app_start in a batch with a large diagnostic', async () => {
    const body = {
      events: [
        { name: 'console_warn', data: { stack: 'x'.repeat(200_000) } },
        { name: 'app_start' },
      ],
    };
    await request(app.getHttpServer())
      .post('/logs')
      .send(body)
      .expect(201, { body });
  });

  afterAll(async () => {
    await app.close();
  });
  it('accepts a long dialogue for compression beyond the default 100 KB', async () => {
    const body = {
      source: 'History '.repeat(20000),
      retainedHistory: 'Recent turns',
    };
    await request(app.getHttpServer())
      .post('/ai/dialog-context/compress')
      .send(body)
      .expect(201, { body });
  });

  it.each(['/sessions/refresh', '/auth/sign-in-with-google'])(
    'preserves JSON fields on %s',
    async (path) => {
      const body = {
        userId: 167,
        uuid: '68e5380f-7b93-444c-9ea9-7eec5d60e933',
        deviceId: 'd48d7c89-8790-4eae-8f34-edb7fcc3d495',
        ts: 1790701200000,
      };
      await request(app.getHttpServer())
        .post(path)
        .send(body)
        .expect(201, { body });
    },
  );

  it('accepts period context above 100 KB', async () => {
    const body = { context: 'x'.repeat(150 * 1024) };
    await request(app.getHttpServer())
      .post('/ai/periodic-analyses')
      .send(body)
      .expect(201, { body });
  });

  it.each(memoryRoutes)('accepts exactly 1 MiB of JSON on %s', async (path) => {
    const limit = 1024 * 1024;
    const overhead = Buffer.byteLength(JSON.stringify({ text: '' }));
    const body = { text: 'x'.repeat(limit - overhead) };
    await request(app.getHttpServer())
      .post(path)
      .send(body)
      .expect(201, { body });
    expect(saveServerLog).not.toHaveBeenCalled();
  });

  it.each(memoryRoutes)(
    'returns and logs 413 above 1 MiB on %s',
    async (path) => {
      const limit = 1024 * 1024;
      const text = 'PRIVATE_ENTRY';
      const overhead = Buffer.byteLength(JSON.stringify({ text }));
      const body = { text: text + 'x'.repeat(limit + 1 - overhead) };
      const requestId = randomUUID();
      await request(app.getHttpServer())
        .post(path)
        .set('x-request-id', requestId)
        .send(body)
        .expect('x-request-id', requestId)
        .expect(413, { message: 'Payload Too Large', statusCode: 413 });

      expect(saveServerLog).toHaveBeenCalledTimes(1);
      const logged = saveServerLog.mock.calls[0][0];
      expect(logged).toMatchObject({
        status: 413,
        method: 'POST',
        path,
        requestId,
        userId: null,
        level: 'warn',
        errorName: 'PayloadTooLargeError',
        meta: {
          details: { type: 'entity.too.large', limit, length: limit + 1 },
        },
      });
      expect(JSON.stringify(logged)).not.toContain(text);
      expect(reportAiError).not.toHaveBeenCalled();
    },
  );

  it('retains the default JSON limit on auth routes', async () => {
    await request(app.getHttpServer())
      .post('/auth/sign-in-with-google')
      .send({ context: 'x'.repeat(150 * 1024) })
      .expect(413);
  });

  it('rejects period payloads above 1 MB', async () => {
    await request(app.getHttpServer())
      .post('/ai/periodic-analyses')
      .send({ context: 'x'.repeat(1024 * 1024) })
      .expect(413);
  });

  it('preserves the default URL-encoded parser', async () => {
    await request(app.getHttpServer())
      .post('/sessions/refresh')
      .type('form')
      .send({ userId: '167' })
      .expect(201, { body: { userId: '167' } });
  });
});
