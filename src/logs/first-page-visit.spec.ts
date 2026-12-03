import { describe, expect, it, jest } from '@jest/globals';
import { LogsService } from './logs.service';
import { shouldSendEvent } from './event-policy';

const visit = {
  userId: 7,
  userUuid: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  ts: 10000,
  kind: 'ui',
  level: 'info',
  name: 'page_first_open_settings_plans',
} as const;

describe('page visits in the normal log batch', () => {
  it('allows known named pages and excludes creation forms, generic events and raw paths', () => {
    for (const name of [
      'page_first_open',
      'page_first_open_planner_tasks_new',
      'page_first_open_conversation/123',
      'db_success',
      'request_success',
    ]) {
      expect(shouldSendEvent(name, 'info')).toBe(false);
    }
    expect(shouldSendEvent(visit.name, 'info')).toBe(true);
    expect(shouldSendEvent('page_open_settings_plans', 'info')).toBe(true);
    expect(shouldSendEvent('page_open_unknown', 'warn')).toBe(false);
  });
  it('inserts separate openings, ignores transport replay and keeps the earliest time', async () => {
    let first: string | null = null;
    const ids = new Set<string>();
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.startsWith('SELECT')) return [{ first }];
        first = String(params[2]);
        return [];
      }),
      existsBy: jest.fn(async (_entity: unknown, row: { requestId: string }) =>
        ids.has(row.requestId),
      ),
      insert: jest.fn(async (_entity: unknown, row: { requestId: string }) =>
        ids.add(row.requestId),
      ),
    };
    const transaction = (run: (m: typeof manager) => Promise<unknown>) =>
      run(manager);
    const service = new LogsService(
      { manager: { transaction } } as never,
      {} as never,
    );
    const a = {
      ...visit,
      name: 'page_open_settings_plans',
      requestId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaa1',
    };
    const b = {
      ...a,
      requestId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaa2',
      ts: a.ts - 1,
    };
    const later = { ...a, requestId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaa3' };
    const res = await service.ingestBatch(
      { events: [a, b, a, later, { ...a, requestId: undefined }] },
      { requestId: b.requestId },
    );
    expect(res.inserted).toBe(3);
    expect(first).toBe(new Date(b.ts).toISOString());
    expect(ids.size).toBe(3);
  });
  it.each([
    { first: null, inserted: 1, updated: 0 },
    { first: new Date(9000).toISOString(), inserted: 0, updated: 0 },
    { first: new Date(11000).toISOString(), inserted: 0, updated: 1 },
  ])(
    'retains the first opening when previously recorded at $first',
    async ({ first, inserted, updated }) => {
      const manager = {
        query: jest.fn(async () => [{ first }]),
        insert: jest.fn(async () => ({})),
        update: jest.fn(async () => ({})),
      };
      const transaction = (run: (m: typeof manager) => Promise<unknown>) =>
        run(manager);
      const service = new LogsService(
        { manager: { transaction } } as never,
        {} as never,
      );
      const res = await service.ingestBatch(
        { events: [visit, { ...visit, kind: 'app', name: 'app_start' }] },
        {},
      );
      expect(res).toEqual({ inserted: inserted + 1, pageVisitsHandled: true });
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('FOR UPDATE'),
        [7, visit.userUuid, 'settings-plans'],
      );
      expect(manager.insert).toHaveBeenCalledTimes(inserted + 1);
      expect(manager.update).toHaveBeenCalledTimes(updated);
      if (inserted)
        expect(manager.insert).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            name: visit.name,
            userId: 7,
            data: { page: 'settings-plans' },
          }),
        );
    },
  );
});
