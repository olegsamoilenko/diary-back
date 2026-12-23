import { it, expect } from '@jest/globals';
import { reserveJourneyEvent } from './journey-context';

it('one concurrent winner per owner, retry after failure, no repeat after success', async () => {
  const keys = new Map<string, string>();
  const redis = {
    set(key: string, token: string) {
      if (keys.has(key)) return null;
      keys.set(key, token);
      return 'OK';
    },
    eval(_: string, n: number, key: string, token: string, ok: string) {
      if (keys.get(key) === token && ok === '0') keys.delete(key);
    },
  };
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC' }).format(
    new Date(),
  );
  const claim = (id = 1, event = 'entries.2') =>
    reserveJourneyEvent(
      redis as never,
      id,
      '[JOURNEY_EVENT] ' + day + ' ' + event,
      'UTC',
    );
  const [a, b] = await Promise.all([claim(), claim()]);
  expect(a?.event).toBe('entries.2');
  expect(b).toBeUndefined();
  await a?.finish(false);
  const retry = await claim();
  expect(retry).toBeDefined();
  await retry?.finish(true);
  expect(await claim()).toBeUndefined();
  expect(await claim(2)).toBeDefined();
  expect(await claim(2, 'fake')).toBeUndefined();
  for (const event of [
    'victory',
    'reflectAct',
    'senseAct',
    'steadyPractice',
    'followThrough',
    'intentionalWeek',
    'alignedDays',
  ]) {
    expect((await claim(2, event))?.event).toBe(event);
  }
});
