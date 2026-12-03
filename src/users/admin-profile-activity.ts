import { logUserMatch } from '../logs/log-user-match';
import {
  tourCardFieldsSql,
  type TourCardFields,
} from '../logs/tour-card-fields';
import {
  activityEventsCte,
  type ReturningUserActivityRow,
  userOpensCte,
  visitEventsCte,
} from './admin-returning-users';

export type ProfileActivityDay = {
  date: string;
  visitTimes: string[];
  uncertainLegacyCount: boolean;
  actions: ReturningUserActivityRow['actions'];
  firstPages: { page: string; at: string }[];
  logCount: number;
  eventCounts: { name: string; count: number }[];
};

export type ProfileLogRow = TourCardFields & {
  id: string;
  ts: Date;
  name: string;
  kind: string;
  level: string;
  source: string;
};

// An explicit owner wins over UUID fallback, as in the returning-user report.
const logPeriod = `l.ts >= ($1::date::timestamp AT TIME ZONE $3)
    AND l.ts < (($2::date + 1)::timestamp AT TIME ZONE $3)
    AND l.ts <= CURRENT_TIMESTAMP`;

const profileLogs = `
  FROM logs l JOIN users u ON u.id = $4 AND
    ${logUserMatch}
  WHERE ${logPeriod}`;

export const eventStatsSql = `
  SELECT l.name, count(*)::int AS count, count(DISTINCT u.id)::int AS users
  FROM logs l LEFT JOIN users u ON ${logUserMatch}
  WHERE ${logPeriod} GROUP BY l.name ORDER BY count DESC, l.name`;

export const eventRankingSql = `WITH ranked AS (
  SELECT u.id, count(*)::int AS count,
    count(DISTINCT (l.ts AT TIME ZONE $3)::date)::int AS days
  FROM logs l JOIN users u ON ${logUserMatch}
  WHERE ${logPeriod} AND ($4::text IS NULL OR l.name = $4)
  GROUP BY u.id
), page AS (
  SELECT * FROM ranked ORDER BY count DESC, id LIMIT $5 OFFSET $6
)
SELECT (SELECT count(*)::int FROM ranked) AS total,
  COALESCE(json_agg(page ORDER BY count DESC, id), '[]') AS rows FROM page`;

export const profileActivitySql = `WITH ${userOpensCte('profile')}, ${visitEventsCte},
  visitors AS (SELECT id FROM users WHERE id = $4), ${activityEventsCte()},
  visits AS (
    SELECT day, json_agg(opened_at ORDER BY opened_at) AS times
    FROM visit_events GROUP BY day
  ), legacy AS (
    SELECT DISTINCT day FROM opens WHERE name = 'request_success' AND session_id IS NULL
  ), creations AS (
    SELECT (occurred_at AT TIME ZONE $3)::date AS day,
      json_agg(json_build_object('type', type, 'at', occurred_at, 'hasAiAnalysis', has_ai_analysis)
        ORDER BY occurred_at, type) AS actions FROM action_events GROUP BY 1
  ), event_counts AS (
    SELECT (l.ts AT TIME ZONE $3)::date AS day, l.name, count(*)::int AS count
    ${profileLogs} GROUP BY 1, l.name
  ), log_days AS (
    SELECT day, sum(count)::int AS count,
      json_agg(json_build_object('name', name, 'count', count) ORDER BY count DESC, name) AS events
    FROM event_counts GROUP BY day
  ), pages AS (
    SELECT (p.value::timestamptz AT TIME ZONE $3)::date AS day,
      json_agg(json_build_object('page', p.key, 'at', p.value) ORDER BY p.value, p.key) AS firsts
    FROM users u CROSS JOIN LATERAL jsonb_each_text(u."firstPageVisits") p
    WHERE u.id = $4 AND p.value::timestamptz >= ($1::date::timestamp AT TIME ZONE $3)
      AND p.value::timestamptz < (($2::date + 1)::timestamp AT TIME ZONE $3)
    GROUP BY 1
  ), days AS (
    SELECT day FROM visits UNION SELECT day FROM creations
    UNION SELECT day FROM log_days UNION SELECT day FROM pages
  )
  SELECT days.day::text AS date, coalesce(times, '[]') AS "visitTimes",
    (legacy.day IS NOT NULL) AS "uncertainLegacyCount", coalesce(actions, '[]') AS actions,
    coalesce(firsts, '[]') AS "firstPages", coalesce(log_days.count, 0) AS "logCount",
    coalesce(log_days.events, '[]') AS "eventCounts"
  FROM days LEFT JOIN visits USING (day) LEFT JOIN legacy USING (day)
    LEFT JOIN creations USING (day) LEFT JOIN log_days USING (day) LEFT JOIN pages USING (day)
  ORDER BY days.day DESC`;

export const profileDayLogsSql = `WITH matched AS (
  SELECT l.id, l.ts, l.name, l.kind, l.level, l.source, ${tourCardFieldsSql}
  ${profileLogs}
    AND ($5::boolean OR l.level IN ('error','warn') OR l.kind IN ('app','ui','ai','iap'))
  ), page AS (
    SELECT * FROM matched ORDER BY ts, id LIMIT $6 OFFSET $7
  )
  SELECT (SELECT count(*)::int FROM matched) AS total,
    coalesce((SELECT json_agg(json_build_object('id', id::text, 'ts', ts,
      'name', name, 'kind', kind, 'level', level, 'source', source,
      'step', step, 'cardNumber', "cardNumber", 'cardTotal', "cardTotal") ORDER BY ts, id)
      FROM page), '[]') AS rows`;

export const profileLogDetailSql = `
  SELECT l.id::text, l.ts, l.name, l.kind, l.level, l.source, l."userId", l."userUuid",
    l."sessionId", l."requestId", l."createdAt", l."appData", l.device, l.data, l.ip, l.ua
  ${profileLogs} AND l.id::text = $5`;
