import { Injectable } from '@nestjs/common';
import { diagnosticLevel, shouldSendEvent } from './event-policy';
import { diagnosticRoute, sanitizeDiagnostic } from './sanitizeDiagnostic';
import { InjectRepository } from '@nestjs/typeorm';
import { DeepPartial, EntityManager, Repository } from 'typeorm';
import { Log } from './entities/log.entity';
import { LogBatchDto } from './dto/log-batch.dto';
import { LogEventDto } from './dto/log-event.dto';
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { LogsLevel } from './types';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { ServerHttpLog } from './entities/server-http-logs.entity';
import { ServerHttpFailDto } from './dto/http-fail.dto';
import { pageFromEventName, type VisitPage } from './visitPages';
import { logUserMatch } from './log-user-match';

dayjs.extend(isoWeek);
dayjs.extend(utc);
dayjs.extend(timezone);

type QueryParam = string | number;

function normalizePlannerRejection(event: LogEventDto): LogEventDto {
  if (event.source === 'backend' || event.kind !== 'error') return event;
  const operation =
    event.name === 'planner_creation_rejected'
      ? 'create'
      : event.name === 'planner_change_rejected'
        ? 'change'
        : null;
  if (!operation) return event;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const name = 'planner_action_rejected';
  return {
    ...event,
    name,
    level:
      operation === 'change' &&
      'reason' in data &&
      data.reason === 'missing_command'
        ? 'error'
        : event.level,
    data: { ...data, event: name, operation },
  };
}

type SearchTermPageRow = {
  page: number | string;
};

// Build 284 logs a cold start before its saved user is hydrated. Its later
// startup-sync events identify returning accounts. Keep foreground diagnostics
// for compatibility even though the chart uses only startup requests for 284.
function isLegacy284OpenSignal(event: LogEventDto): boolean {
  if (
    event.appData?.appBuild !== '284' ||
    event.level !== 'info' ||
    (event.source != null && event.source !== 'frontend')
  )
    return false;

  const id = Number(event.userId);
  if (
    !(Number.isSafeInteger(id) && id > 0) &&
    !(typeof event.userUuid === 'string' && isUuid(event.userUuid))
  )
    return false;

  const data = event.data;
  if (!data || typeof data !== 'object') return false;
  if (event.kind === 'app' && event.name === 'app_state_change')
    return 'state' in data && data.state === 'active';

  return (
    event.kind === 'perf' &&
    event.name === 'request_success' &&
    'method' in data &&
    data.method === 'POST' &&
    'url' in data &&
    (data.url === '/users/me' || data.url === '/subscriptions/bootstrap') &&
    '_origin' in data &&
    data._origin != null &&
    typeof data._origin === 'object' &&
    'component' in data._origin &&
    data._origin.component === '_Layout'
  );
}

@Injectable()
export class LogsService {
  constructor(
    @InjectRepository(Log)
    private readonly repo: Repository<Log>,
    @InjectRepository(ServerHttpLog)
    private readonly serverHttpRepo: Repository<ServerHttpLog>,
  ) {}

  private async recordPageVisit(
    manager: EntityManager,
    row: Omit<Log, 'id' | 'createdAt'>,
    page: VisitPage,
  ): Promise<number> {
    if (
      !row.userId ||
      !row.userUuid ||
      !isUuid(row.userUuid) ||
      row.kind !== 'ui' ||
      row.source !== 'frontend'
    )
      return 0;
    const repeatedVisitsSupported = row.name.startsWith('page_open_');
    if (repeatedVisitsSupported && !row.requestId) return 0;
    const ts = new Date(Math.min(row.ts.getTime(), Date.now()));
    // Serialize retries and first-visit updates for the same account.
    const [previous] = await manager.query<{ first: string | null }[]>(
      'SELECT "firstPageVisits" ->> $3::text AS first FROM users WHERE id = $1 AND uuid = $2 FOR UPDATE',
      [row.userId, row.userUuid, page],
    );
    if (!previous) return 0;
    const earlier =
      !previous.first || ts.getTime() < Date.parse(previous.first);
    if (repeatedVisitsSupported) {
      if (
        await manager.existsBy(Log, {
          userId: row.userId,
          requestId: row.requestId!,
          name: row.name,
        })
      )
        return 0;
    } else if (!earlier) return 0;
    if (earlier) {
      await manager.query(
        'UPDATE users SET "firstPageVisits" = "firstPageVisits" || jsonb_build_object($2::text, $3::text) WHERE id = $1',
        [row.userId, page, ts.toISOString()],
      );
    }
    if (!repeatedVisitsSupported && previous.first) {
      await manager.update(Log, { userId: row.userId, name: row.name }, { ts });
      return 0;
    }
    await manager.insert(Log, {
      ...row,
      ts,
      data: { page },
    } as QueryDeepPartialEntity<Log>);
    return 1;
  }

  async ingestBatch(
    batch: LogBatchDto,
    meta: { ip?: string | null; ua?: string | null; requestId?: string | null },
  ): Promise<{ inserted: number; pageVisitsHandled?: true }> {
    const regularEvents = batch.events.filter(
      (event) =>
        shouldSendEvent(event.name, event.level, event.data) ||
        isLegacy284OpenSignal(event),
    );
    const rows = regularEvents.map(normalizePlannerRejection).map((e) => {
      const ts = new Date(Number(e.ts || Date.now()));
      const userId =
        e.userId === null || e.userId === undefined
          ? null
          : Number.isFinite(Number(e.userId))
            ? Number(e.userId)
            : null;

      const userUuid =
        e.userUuid === null || e.userUuid === undefined ? null : e.userUuid;

      const requestId =
        e.requestId && isUuid(e.requestId)
          ? e.requestId
          : e.name.startsWith('page_open_')
            ? null
            : (meta.requestId ?? null);

      return {
        ts,
        level: diagnosticLevel(e.name, e.level),
        source: e.source ?? 'frontend',
        kind: e.kind,
        name: e.name,
        userId,
        userUuid,
        sessionId: e.sessionId ?? null,
        appData: sanitizeDiagnostic(e.appData ?? null) as Log['appData'],
        // eslint-disable @typescript-eslint/no-unsafe-assignment
        device: sanitizeDiagnostic(e.device ?? null) as Log['device'],
        data: sanitizeDiagnostic(e.data ?? null) as Log['data'],
        requestId,
        ip: meta.ip ?? null,
        ua: meta.ua ?? null,
      };
    });

    if (rows.length === 0) return { inserted: 0 };

    if (rows.some((row) => pageFromEventName(row.name))) {
      return this.repo.manager.transaction(async (manager) => {
        const ordinary = rows.filter((row) => !pageFromEventName(row.name));
        if (ordinary.length)
          await manager.insert(Log, ordinary as QueryDeepPartialEntity<Log>[]);
        let inserted = ordinary.length;
        // Consistent lock order for batches buffered across an account switch.
        for (const row of rows.sort(
          (a, b) => (a.userId ?? 0) - (b.userId ?? 0),
        )) {
          const page = pageFromEventName(row.name);
          if (page) inserted += await this.recordPageVisit(manager, row, page);
        }
        return { inserted, pageVisitsHandled: true };
      });
    }
    await this.repo
      .createQueryBuilder()
      .insert()
      .into(Log)
      .values(rows as unknown as QueryDeepPartialEntity<Log>[])
      .execute();

    return { inserted: rows.length };
  }

  async getLogs(
    startDate?: string,
    endDate?: string,
    level?: LogsLevel,
    userId?: number,
    userUuid?: string,
    searchTerm?: string,
    page = 1,
    limit = 50,
    profile?: { id: number; event?: string },
  ): Promise<{
    logs: Log[];
    eventCounts?: { name: string; count: number }[];
    total: number;
    page: number;
    pageCount: number;
    limit: number;
  }> {
    const endPlus1 = dayjs(endDate).add(1, 'day').format('YYYY-MM-DD');
    const qb = this.repo.createQueryBuilder('l');

    const TZ = 'Europe/Kyiv';
    const isDateOnly = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

    if (isDateOnly(startDate) || isDateOnly(endDate)) {
      if (startDate && endDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date BETWEEN :sd AND :ed`, {
          tz: TZ,
          sd: startDate,
          ed: endDate,
        });
      } else if (startDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date >= :sd`, {
          tz: TZ,
          sd: startDate,
        });
      } else if (endDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date <= :ed`, {
          tz: TZ,
          ed: endDate,
        });
      }
    } else {
      if (startDate) {
        const start = new Date(startDate);
        if (!isNaN(start.getTime())) qb.andWhere('l.ts >= :start', { start });
      }
      if (endDate) {
        const end = new Date(endPlus1);
        if (!isNaN(end.getTime())) qb.andWhere('l.ts < :end', { end });
      }
    }

    let eventCounts: { name: string; count: number }[] | undefined;
    if (profile) {
      qb.innerJoin('users', 'u', `u.id = :profileId AND ${logUserMatch}`, {
        profileId: profile.id,
      });
      qb.andWhere('l.ts <= CURRENT_TIMESTAMP');
      eventCounts = await qb
        .clone()
        .select('l.name', 'name')
        .addSelect('COUNT(*)::int', 'count')
        .groupBy('l.name')
        .orderBy('count', 'DESC')
        .addOrderBy('l.name', 'ASC')
        .getRawMany();
      if (profile.event !== undefined)
        qb.andWhere('l.name = :event', { event: profile.event });
    }
    if (
      level === LogsLevel.INFO ||
      level === LogsLevel.WARN ||
      level === LogsLevel.ERROR
    )
      qb.andWhere('l.level = :level', { level });

    if (level === LogsLevel.WARN_ERROR) {
      qb.andWhere('l.level IN (:...levels)', {
        levels: [LogsLevel.ERROR, LogsLevel.WARN],
      });
    }

    if (typeof userId === 'number' && userId > 0)
      qb.andWhere('l.userId = :userId', { userId });

    if (userUuid) qb.andWhere('l.userUuid = :userUuid', { userUuid });

    const normalizedSearchTerm = searchTerm?.trim();

    if (normalizedSearchTerm) {
      qb.andWhere(
        `(COALESCE(l.name, '') ILIKE :searchTerm OR COALESCE(l.data::text, '') ILIKE :searchTerm)`,
        { searchTerm: `%${normalizedSearchTerm}%` },
      );
    }

    const safeLimit = Math.min(Math.max(limit ?? 50, 1), 200);
    const safePage = Math.max(page ?? 1, 1);

    const [logs, total] = await qb
      .orderBy('l.ts', 'DESC')
      .addOrderBy('l.id', 'DESC')
      .take(safeLimit)
      .skip((safePage - 1) * safeLimit)
      .getManyAndCount();

    return {
      logs,
      ...(eventCounts && { eventCounts }),
      total,
      page: safePage,
      pageCount: Math.max(1, Math.ceil(total / safeLimit)),
      limit: safeLimit,
    };
  }

  async getLogsByUuid(
    uuid: string,
    level: LogsLevel,
    page: number,
    limit: number,
    searchTerm?: string,
  ) {
    if (!uuid) return null;

    const safeLimit = Math.min(Math.max(limit ?? 50, 1), 200);
    const safePage = Math.max(page ?? 1, 1);
    const normalizedSearchTerm = searchTerm?.trim();

    const qb = this.repo.createQueryBuilder('l');

    if (
      level === LogsLevel.INFO ||
      level === LogsLevel.WARN ||
      level === LogsLevel.ERROR
    ) {
      qb.andWhere('l.level = :level', { level });
    }

    if (level === LogsLevel.WARN_ERROR) {
      qb.andWhere('l.level IN (:...levels)', {
        levels: [LogsLevel.ERROR, LogsLevel.WARN],
      });
    }

    qb.andWhere('l.userUuid = :userUuid', { userUuid: uuid });

    const [logs, total] = await qb
      .orderBy('l.ts', 'DESC')
      .addOrderBy('l.id', 'DESC')
      .take(safeLimit)
      .skip((safePage - 1) * safeLimit)
      .getManyAndCount();

    let searchTermPages: number[] = [];

    if (normalizedSearchTerm) {
      const params: QueryParam[] = [uuid];
      let paramIndex = 2;

      const mWhere: string[] = ['m."userUuid" = $1'];
      const bWhere: string[] = ['b."userUuid" = $1'];

      if (
        level === LogsLevel.INFO ||
        level === LogsLevel.WARN ||
        level === LogsLevel.ERROR
      ) {
        mWhere.push(`m.level = $${paramIndex}`);
        bWhere.push(`b.level = $${paramIndex}`);
        params.push(level);
        paramIndex++;
      }

      if (level === LogsLevel.WARN_ERROR) {
        mWhere.push(`m.level IN ($${paramIndex}, $${paramIndex + 1})`);
        bWhere.push(`b.level IN ($${paramIndex}, $${paramIndex + 1})`);
        params.push(LogsLevel.ERROR, LogsLevel.WARN);
        paramIndex += 2;
      }

      const searchParam = `$${paramIndex}`;
      params.push(`%${normalizedSearchTerm}%`);
      paramIndex++;

      const limitParam = `$${paramIndex}`;
      params.push(safeLimit);

      const rows = await this.repo.manager.query<SearchTermPageRow[]>(
        `
      SELECT DISTINCT
        CEIL((
          (
            SELECT COUNT(*)
            FROM logs b
            WHERE ${bWhere.join(' AND ')}
              AND (
                b.ts > m.ts
                OR (b.ts = m.ts AND b.id > m.id)
              )
          ) + 1
        )::numeric / ${limitParam}::numeric)::int AS page
      FROM logs m
      WHERE ${mWhere.join(' AND ')}
        AND COALESCE(m.data::text, '') ILIKE ${searchParam}
      ORDER BY page ASC
    `,
        params,
      );

      searchTermPages = rows.map((row: { page: number | string }) =>
        Number(row.page),
      );
    }

    return {
      logs,
      total,
      page: safePage,
      pageCount: Math.max(1, Math.ceil(total / safeLimit)),
      limit: safeLimit,
      searchTermPages,
    };
  }

  async getServerLogs(
    startDate?: string,
    endDate?: string,
    level?: LogsLevel,
    userId?: number,
    userUuid?: string,
    page = 1,
    limit = 50,
  ): Promise<{
    logs: ServerHttpLog[];
    total: number;
    page: number;
    pageCount: number;
    limit: number;
  }> {
    const endPlus1 = dayjs(endDate).add(1, 'day').format('YYYY-MM-DD');
    const qb = this.serverHttpRepo.createQueryBuilder('l');

    const TZ = 'Europe/Kyiv';
    const isDateOnly = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

    if (isDateOnly(startDate) || isDateOnly(endDate)) {
      if (startDate && endDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date BETWEEN :sd AND :ed`, {
          tz: TZ,
          sd: startDate,
          ed: endDate,
        });
      } else if (startDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date >= :sd`, {
          tz: TZ,
          sd: startDate,
        });
      } else if (endDate) {
        qb.andWhere(`(l.ts AT TIME ZONE :tz)::date <= :ed`, {
          tz: TZ,
          ed: endDate,
        });
      }
    } else {
      if (startDate) {
        const start = new Date(startDate);
        if (!isNaN(start.getTime())) qb.andWhere('l.ts >= :start', { start });
      }
      if (endDate) {
        const end = new Date(endPlus1);
        if (!isNaN(end.getTime())) qb.andWhere('l.ts < :end', { end });
      }
    }

    if (level === LogsLevel.WARN)
      qb.andWhere('l.level = :lvl', { lvl: 'warn' });
    if (level === LogsLevel.ERROR)
      qb.andWhere('l.level = :lvl', { lvl: 'error' });

    if (level === LogsLevel.WARN_ERROR) {
      qb.andWhere('l.level IN (:...lvls)', { lvls: ['warn', 'error'] });
    }

    if (level === LogsLevel.INFO)
      return {
        logs: [],
        total: 0,
        page: 1,
        pageCount: 1,
        limit: Math.min(Math.max(limit ?? 50, 1), 200),
      };

    if (typeof userId === 'number' && userId > 0)
      qb.andWhere('l.userId = :userId', { userId });

    if (userUuid) qb.andWhere('l.userUuid = :userUuid', { userUuid });

    const safeLimit = Math.min(Math.max(limit ?? 50, 1), 200);
    const safePage = Math.max(page ?? 1, 1);

    const [logs, total] = await qb
      .orderBy('l.ts', 'DESC')
      .addOrderBy('l.id', 'DESC')
      .take(safeLimit)
      .skip((safePage - 1) * safeLimit)
      .getManyAndCount();

    return {
      logs,
      total,
      page: safePage,
      pageCount: Math.max(1, Math.ceil(total / safeLimit)),
      limit: safeLimit,
    };
  }

  private toIntOrNull(v: unknown): number | null {
    if (v === null || v === undefined) return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  async createServerHttpFail(dto: ServerHttpFailDto, privateContext?: unknown) {
    const projected = sanitizeDiagnostic(
      {
        errorName: dto.errorName,
        errorMessage: dto.errorMessage,
        stack: dto.stack,
        query: dto.query,
        meta: dto.meta,
      },
      privateContext,
    );
    const detail = (
      typeof projected === 'object' && projected !== null ? projected : {}
    ) as Partial<ServerHttpLog>;
    const log = this.serverHttpRepo.create({
      ts: new Date(dto.ts),
      level: dto.level,
      kind: 'http',
      status: dto.status,
      method: dto.method,
      path: diagnosticRoute(dto.path),
      query: detail.query ?? null,
      durationMs: typeof dto.durationMs === 'number' ? dto.durationMs : null,
      userId: this.toIntOrNull(dto.userId),
      userUuid: dto.userUuid ?? null,
      requestId: dto.requestId ?? null,
      ip: dto.ip ?? null,
      ua: dto.ua ?? null,
      origin: dto.origin ?? null,
      referer: dto.referer ? diagnosticRoute(dto.referer) : null,
      errorName: detail.errorName ?? null,
      errorMessage: detail.errorMessage ?? null,
      stack: detail.stack ?? null,
      meta: detail.meta ?? null,
    });

    await this.serverHttpRepo.save(log);
    return log.id;
  }
}
