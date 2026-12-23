import type { EntityManager } from 'typeorm';

export async function recordDeviceOpen(
  db: EntityManager,
  userId: number,
  deviceId: string,
  type: 'web' | 'phone' | 'tablet' | 'android',
  model: unknown,
) {
  const name =
    typeof model === 'string'
      ? Array.from(model.replace(/\p{Cc}/gu, ' ').trim())
          .slice(0, 80)
          .join('') || null
      : null;
  // A foreground observation must not extend session lifetime or update lastUsedAt.
  await db.query(
    `UPDATE user_sessions SET "deviceType"=$3, "deviceModel"=$4, "lastOpenedAt"=now()
    WHERE "userId"=$1 AND "deviceId"=$2 AND (("pairingKind" IS NOT DISTINCT FROM 'web') = ($3::varchar='web'))
    AND ("lastOpenedAt" IS NULL OR "lastOpenedAt"<now()-interval '5 minutes'
      OR "deviceType" IS DISTINCT FROM $3 OR "deviceModel" IS DISTINCT FROM $4)`,
    [userId, deviceId, type, name],
  );
}

const sessions = `SELECT "userId", CASE WHEN "pairingKind"='web' THEN 'web'
  WHEN "deviceType" IN ('phone','tablet') THEN "deviceType" ELSE 'android' END AS kind,
  coalesce("deviceModel", nullif("journalLabel",'Android')) AS model, "lastOpenedAt",
  "pairingKind" IS NOT NULL AS linked
  FROM user_sessions WHERE ("pairingKind" IS DISTINCT FROM 'web' OR "createdAt" > (now() AT TIME ZONE 'UTC') - interval '30 days')`;

type DeviceKind = 'web' | 'phone' | 'tablet' | 'android';

export function profileDevices(db: EntityManager, userId: number) {
  return db.query<
    {
      kind: DeviceKind;
      model: string | null;
      lastOpenedAt: Date | null;
      linked: boolean;
    }[]
  >(
    `SELECT kind, model, "lastOpenedAt", linked FROM (${sessions} AND "userId"=$1) d ORDER BY "lastOpenedAt" DESC NULLS LAST,kind,model`,
    [userId],
  );
}

export function deviceOverview(db: EntityManager) {
  return db.query<
    {
      kind: DeviceKind | 'all';
      devices: number;
      users: number;
      activeDevices: number;
      activeUsers: number;
      linked: number;
    }[]
  >(`WITH d AS (${sessions}), usage AS (
    SELECT *, "lastOpenedAt" >= now()-interval '30 days' AS active FROM d
  ) SELECT coalesce(kind,'all') AS kind, count(*)::int AS devices,
    count(DISTINCT "userId")::int AS users,
    count(*) FILTER (WHERE active)::int AS "activeDevices",
    count(DISTINCT "userId") FILTER (WHERE active)::int AS "activeUsers",
    count(*) FILTER (WHERE linked)::int AS linked
    FROM usage GROUP BY GROUPING SETS ((kind),()) ORDER BY kind`);
}
