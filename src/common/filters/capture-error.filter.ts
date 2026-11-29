import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AiErrorReporterService } from 'src/ai-errors/ai-error-reporter.service';
import { MediaStatusNotFoundException } from 'src/ai/media/media-status-not-found.exception';

import { diagnosticErrorExtras } from 'src/logs/sanitizeDiagnostic';
import { isJsonBodyLimitError } from '../configure-body-parsers';

type RequestContext = {
  user?: Record<string, unknown>;
  requestId?: unknown;
};

type ErrorResponseLocals = {
  __err?: {
    status: number;
    errorName: string | null;
    errorMessage: string | null;
    errorCode: string | null;
    cause?: unknown;
    details?: unknown;
    stack: string | null;
    expectedMediaStatusMiss: boolean;
  };
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeMessage(msg: unknown): string | null {
  if (msg == null) return null;
  if (Array.isArray(msg)) {
    return msg
      .map((item) => normalizeMessage(item))
      .filter((item): item is string => item !== null)
      .join('; ');
  }
  if (typeof msg === 'string') return msg;
  if (typeof msg === 'number' || typeof msg === 'boolean') return String(msg);
  try {
    return JSON.stringify(msg) || null;
  } catch {
    return null;
  }
}

function normalizeIdentifier(value: unknown): number | string | null {
  return typeof value === 'number' || typeof value === 'string' ? value : null;
}

@Catch()
@Injectable()
export class CaptureErrorFilter implements ExceptionFilter {
  constructor(private readonly aiErrorReporter: AiErrorReporterService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    const httpException =
      exception instanceof HttpException
        ? exception
        : isJsonBodyLimitError(exception)
          ? new PayloadTooLargeException()
          : null;
    const status =
      httpException?.getStatus() ?? HttpStatus.INTERNAL_SERVER_ERROR;
    const responseBody = httpException?.getResponse() ?? null;
    const bodyFields = asRecord(responseBody);

    const exceptionData = asRecord(exception);
    const errorName =
      typeof exceptionData.name === 'string' ? exceptionData.name : null;

    let errorMessage: string | null = null;

    if (httpException) {
      errorMessage =
        normalizeMessage(bodyFields.message) ??
        normalizeMessage(bodyFields.error) ??
        normalizeMessage(exceptionData.message);
    } else {
      errorMessage = normalizeMessage(exceptionData.message);
    }

    const stack =
      typeof exceptionData.stack === 'string' ? exceptionData.stack : null;
    const errorCode =
      normalizeIdentifier(
        bodyFields.errorCode ?? bodyFields.code ?? exceptionData.code,
      )?.toString() ?? null;

    const fullPath = req.originalUrl || req.url || '/';
    const path = fullPath.split('?')[0] || '/';
    const requestContext = req as Request & RequestContext;
    const user = requestContext.user ?? {};
    const userId = normalizeIdentifier(user.id ?? user.userId);
    const requestId =
      typeof requestContext.requestId === 'string'
        ? requestContext.requestId
        : null;

    const expectedMediaStatusMiss =
      exception instanceof MediaStatusNotFoundException;
    if (
      this.aiErrorReporter.shouldReportHttpError({
        path,
        status,
        userId,
        expectedMediaStatusMiss,
      })
    ) {
      const body = asRecord(req.body as unknown);
      const model =
        typeof (body.aiModel ?? body.model) === 'string'
          ? String(body.aiModel ?? body.model)
          : null;
      this.aiErrorReporter.report({
        operation: `HTTP ${req.method} ${path}`,
        transport: 'http',
        error: exception,
        status,
        code: errorCode,
        userId,
        model,
        requestId,
      });
    }

    (res.locals as unknown as ErrorResponseLocals).__err = {
      status,
      errorName,
      errorMessage,
      errorCode,
      stack,
      expectedMediaStatusMiss,
      cause: exceptionData.cause,
      details: {
        ...diagnosticErrorExtras(exception),
        response: responseBody ?? asRecord(exceptionData.response).data,
        upstreamStatus:
          asRecord(exceptionData.response).status ?? exceptionData.status,
        upstreamRequestId: exceptionData.request_id,
        errno: exceptionData.errno,
        syscall: exceptionData.syscall,
        driverError: exceptionData.driverError,
        detail: exceptionData.detail,
      },
    };

    if (httpException) {
      res.status(status).json(responseBody);
      return;
    }

    res.status(status).json({
      statusCode: status,
      message: 'Internal server error',
    });
  }
}
