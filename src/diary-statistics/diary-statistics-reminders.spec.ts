import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DiaryStatisticsService } from './diary-statistics.service';
import { createDiaryStat } from './diary-stat-ai-input';

jest.mock('./diary-stat-ai-input', () => ({ createDiaryStat: jest.fn() }));
jest.mock('../push-notifications/push-notifications.service', () => ({
  PushNotificationsService: class {},
}));

describe('DiaryStatisticsService check-in activity', () => {
  const user = { id: 167 };
  const stat = { createdAt: new Date('2026-10-09T10:00:00Z') };
  const userStatistics = { incrementCheckinStat: jest.fn() };
  const notifications = {
    markDiaryActivityCreated: jest.fn<() => Promise<void>>(),
  };
  const insert = {
    insert: jest.fn().mockReturnThis(),
    into: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    orIgnore: jest.fn().mockReturnThis(),
    returning: jest.fn().mockReturnThis(),
    execute: jest.fn<() => Promise<{ raw: unknown[] }>>(),
  };
  let service: DiaryStatisticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    (createDiaryStat as any).mockResolvedValue({ stat, created: true });
    notifications.markDiaryActivityCreated.mockResolvedValue(undefined);
    service = new DiaryStatisticsService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        findById: jest.fn<() => Promise<typeof user>>().mockResolvedValue(user),
      } as any,
      { createQueryBuilder: () => insert } as any,
      userStatistics as any,
      notifications as any,
    );
  });

  it('records the original moment timestamp and treats a repeated delivery as success', async () => {
    const data = {
      ownerId: user.id,
      momentId: '3b11bf46-89e2-4faf-b472-eaed290fec60',
      createdAt: stat.createdAt.toISOString(),
    };
    insert.execute
      .mockResolvedValueOnce({ raw: [{ id: 1 }] })
      .mockResolvedValueOnce({ raw: [] });
    await expect(service.addMomentStat(user.id, data)).resolves.toEqual({
      recorded: true,
    });
    await expect(service.addMomentStat(user.id, data)).resolves.toEqual({
      recorded: true,
    });
    expect(insert.values).toHaveBeenCalledWith({
      userId: user.id,
      momentId: data.momentId,
      createdAt: stat.createdAt,
    });
    expect(insert.orIgnore).toHaveBeenCalledTimes(2);
    expect(notifications.markDiaryActivityCreated).toHaveBeenCalledTimes(1);
    expect(createDiaryStat).not.toHaveBeenCalled();
    await expect(service.addMomentStat(user.id + 1, data)).rejects.toThrow();
    expect(insert.execute).toHaveBeenCalledTimes(2);
  });

  it.each(['daily', 'photo', 'morning'])(
    'records %s check-ins without AI as diary activity',
    async (name) => {
      const data = { aiRequested: false };
      expect(await service.addCheckinStat(user.id, name, data)).toBe(stat);
      expect(createDiaryStat).toHaveBeenCalledWith(
        expect.anything(),
        'checkin',
        user,
        expect.objectContaining(data),
      );
      expect(notifications.markDiaryActivityCreated).toHaveBeenCalledWith({
        userId: user.id,
        activityCreatedAt: stat.createdAt,
      });
    },
  );

  it('does not restart the reminder cycle for a deduplicated check-in', async () => {
    (createDiaryStat as any).mockResolvedValue({ stat, created: false });
    await service.addCheckinStat(user.id, 'morning');
    expect(notifications.markDiaryActivityCreated).not.toHaveBeenCalled();
    expect(userStatistics.incrementCheckinStat).not.toHaveBeenCalled();
  });

  it('keeps a saved check-in when notification bookkeeping fails', async () => {
    notifications.markDiaryActivityCreated.mockRejectedValue(
      new Error('unavailable'),
    );
    await expect(service.addCheckinStat(user.id, 'morning')).resolves.toBe(
      stat,
    );
  });
});
