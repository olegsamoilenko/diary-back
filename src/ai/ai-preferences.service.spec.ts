import { describe, expect, it, jest } from '@jest/globals';
import type { Repository } from 'typeorm';
import { AiPreferencesService } from './ai-preferences.service';
import { DEFAULT_AI_PREFERENCES } from './ai-preferences.defaults';
import { UserAiPreferences } from './entities/user-ai-preferences.entity';

describe('account tone and style', () => {
  it('broadcasts after commit, protects newer preferences and preserves a custom style when clearing the preset', async () => {
    let committed = false;
    let row = {
      prefsJson: structuredClone(DEFAULT_AI_PREFERENCES),
      updatedAt: new Date(),
      rowVersion: 1,
    };
    const repo = {
      findOne: jest.fn(async () => structuredClone(row)),
      save: jest.fn(async (next: typeof row) => {
        row = { ...next, rowVersion: row.rowVersion + 1 };
        return row;
      }),
    };
    const manager = { getRepository: () => repo };
    const service = new AiPreferencesService({
      manager: {
        transaction: async (work: (tx: typeof manager) => Promise<unknown>) => {
          committed = false;
          const result = await work(manager);
          committed = true;
          return result;
        },
      },
    } as unknown as Repository<UserAiPreferences>);
    const events: number[] = [];
    service.settingsChanged.subscribe((owner) => {
      expect(committed).toBe(true);
      events.push(owner);
    });
    const preset = await service.changeByPreset(7, 'concise', 1);
    expect(preset.prefsJson).toMatchObject({
      preset: 'concise',
      style: { length: 'short' },
    });
    const changed = await service.patchForUser(
      7,
      { style: { tone: 'calm' } },
      2,
    );
    expect(changed.prefsJson).toMatchObject({
      preset: null,
      style: { length: 'short', tone: 'calm' },
    });
    expect(repo.save.mock.calls.at(-1)?.[0]).toMatchObject({
      preset: null,
      tone: 'calm',
    });
    await expect(service.changeByPreset(7, 'deep', 2)).rejects.toMatchObject({
      status: 409,
    });
    const cleared = await service.changeByPreset(7, null, 3);
    expect(cleared.prefsJson.style).toEqual(changed.prefsJson.style);
    expect(events).toEqual([7, 7, 7]);
  });
});
