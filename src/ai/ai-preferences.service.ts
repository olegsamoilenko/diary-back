import { Injectable, BadRequestException, HttpStatus } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { UserAiPreferences } from './entities/user-ai-preferences.entity';
import { DEFAULT_AI_PREFERENCES } from './ai-preferences.defaults';
import { deriveColumnsFromPrefs } from './ai-preferences.derive';
import { AiPreferences, AiPrefsPayload, StylePresetId } from './types';
import { Subject } from 'rxjs';
import { User } from '../users/entities/user.entity';
import deepmerge from 'deepmerge';
import { getStyleByPreset, isStylePreset } from './utils/presets';
import throwError from 'src/common/utils/error';

type Mergeable = Record<string, unknown>;

export function mergePrefs<T extends Mergeable>(base: T, patch: Mergeable): T {
  return deepmerge<T>(base, patch as T, {
    arrayMerge: (_destinationArray: unknown[], sourceArray: unknown[]) =>
      sourceArray,
  });
}

@Injectable()
export class AiPreferencesService {
  constructor(
    @InjectRepository(UserAiPreferences)
    private readonly repo: Repository<UserAiPreferences>,
  ) {}

  private readonly changes = new Subject<number>();
  readonly settingsChanged = this.changes.asObservable();

  async ensureDefaults(
    userId: number,
    manager?: EntityManager,
  ): Promise<UserAiPreferences> {
    const repository = manager?.getRepository(UserAiPreferences) ?? this.repo;
    const existing = await repository.findOne({ where: { userId } });
    if (existing) return existing;
    if (!manager)
      return repository.manager.transaction((tx) =>
        this.ensureDefaults(userId, tx),
      );
    // Serialize first use even when the preferences row does not exist yet.
    await manager.getRepository(User).findOneOrFail({
      where: { id: userId },
      select: { id: true },
      lock: { mode: 'pessimistic_write' },
    });
    const concurrent = await repository.findOne({ where: { userId } });
    if (concurrent) return concurrent;
    const prefs = DEFAULT_AI_PREFERENCES;
    return repository.save(
      repository.create({
        userId,
        prefsJson: prefs,
        ...deriveColumnsFromPrefs(prefs),
      }),
    );
  }

  private payload(row: UserAiPreferences): AiPrefsPayload {
    return {
      prefsJson: row.prefsJson,
      rowVersion: row.rowVersion,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getForUser(
    userId: number,
    manager?: EntityManager,
  ): Promise<AiPrefsPayload> {
    const repository = manager?.getRepository(UserAiPreferences) ?? this.repo;
    const row = await repository.findOne({
      where: { userId },
      select: { prefsJson: true, rowVersion: true, updatedAt: true },
    });
    return this.payload(row ?? (await this.ensureDefaults(userId, manager)));
  }

  private async change(
    userId: number,
    baseRowVersion: number | undefined,
    transform: (prefs: AiPreferences) => AiPreferences,
  ) {
    const saved = await this.repo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(UserAiPreferences);
      const query = {
        where: { userId },
        lock: { mode: 'pessimistic_write' as const },
      };
      let current = await repo.findOne(query);
      if (!current) {
        await this.ensureDefaults(userId, manager);
        current = await repo.findOneOrFail(query);
      }
      if (baseRowVersion != null && current.rowVersion !== baseRowVersion) {
        throwError(
          HttpStatus.CONFLICT,
          'AI preferences conflict',
          'AI preferences were changed on another device. Please reload and try again.',
          'AI_PREFERENCES_CONFLICT',
        );
      }
      current.prefsJson = transform(current.prefsJson);
      Object.assign(current, deriveColumnsFromPrefs(current.prefsJson));
      return this.payload(await repo.save(current));
    });
    this.changes.next(userId);
    return saved;
  }

  patchForUser(
    userId: number,
    patch: Omit<Partial<AiPreferences>, 'style'> & {
      style?: Partial<AiPreferences['style']>;
    },
    baseRowVersion?: number,
  ) {
    return this.change(userId, baseRowVersion, (prefs) => ({
      ...mergePrefs(prefs, patch),
      preset: null,
    }));
  }

  changeByPreset(
    userId: number,
    preset: StylePresetId | null,
    baseRowVersion?: number,
  ) {
    if (preset !== null && !isStylePreset(preset))
      throw new BadRequestException('Invalid style preset');
    return this.change(userId, baseRowVersion, (prefs) => ({
      ...prefs,
      preset,
      style:
        preset === null
          ? prefs.style
          : mergePrefs(prefs.style, getStyleByPreset(preset)),
    }));
  }
}
