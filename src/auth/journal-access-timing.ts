import { AsyncLocalStorage } from 'node:async_hooks';
import type { INestApplication } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import { DataSource } from 'typeorm';
import { finalize } from 'rxjs';

/** Start before Passport. The controller alone misses JWT and session lookups. */
export function configureJournalAccessTiming(app: INestApplication) {
  if (process.env.NODE_ENV !== 'development') return;
  const current = new AsyncLocalStorage<{
    start: number;
    sql: number;
    count: number;
  }>();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (
      req.method !== 'POST' ||
      req.path !== '/internal/web-link/mobile-session' ||
      req.get('x-nemory-timing') !== '1'
    )
      return next();
    current.run({ start: performance.now(), sql: 0, count: 0 }, next);
  });
  app.get(DataSource).subscribers.push({
    afterQuery(event) {
      const timing = current.getStore();
      if (timing && typeof event.executionTime === 'number') {
        timing.sql += event.executionTime;
        timing.count++;
      }
    },
  });
  app.useGlobalInterceptors({
    intercept(context, next) {
      const timing = current.getStore();
      if (!timing) return next.handle();
      const res = context.switchToHttp().getResponse<Response>();
      return next.handle().pipe(
        finalize(() => {
          if (!res.headersSent)
            res.set(
              'Server-Timing',
              'back;dur=' +
                (performance.now() - timing.start).toFixed(1) +
                ',backsql;dur=' +
                timing.sql +
                ',backqueries;dur=' +
                timing.count,
            );
        }),
      );
    },
  });
}
