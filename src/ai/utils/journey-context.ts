import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const milestones =
  /^(?:level\.(?:Observer|Explorer|Creator|Sage)|(?:entries|observations|habitMonths|goals|tasks|streakDays|rhythmWeeks)\.[1-5]|victory|reflectAct|senseAct|steadyPractice|followThrough|intentionalWeek|alignedDays|firstAction|returning|bothEnds|newHabit|halfway|myStory|awareDay|balance|roots|stepsGoal|productiveWeek|knowSelf|palette|anniversary|horizons)$/;
export async function reserveJourneyEvent(
  redis: Redis | undefined,
  owner: number,
  marker: string | undefined,
  zone: string,
) {
  if (!redis || !marker) return;
  const [, day, event, extra] = marker.split(' ');
  if (!event || extra !== undefined || !milestones.test(event)) return;
  try {
    if (
      day !==
      new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(new Date())
    )
      return;
    const key = `ai:journey:v1:${owner}:${event}`;
    const token = randomUUID();
    if ((await redis.set(key, token, 'EX', 600, 'NX')) !== 'OK') return;
    return {
      event,
      async finish(ok: boolean) {
        try {
          await redis.eval(
            "if redis.call('get',KEYS[1])==ARGV[1] then if ARGV[2]=='1' then return redis.call('expire',KEYS[1],259200) else return redis.call('del',KEYS[1]) end end return 0",
            1,
            key,
            token,
            ok ? '1' : '0',
          );
        } catch {
          /* A lost receipt must not fail a paid answer. */
        }
      },
    };
  } catch {
    return;
  }
}
