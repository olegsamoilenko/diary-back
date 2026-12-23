import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ForumPublicProfile } from '../entities/forum-public-profile.entity';
import { Repository } from 'typeorm';
import { UpdateForumPublicProfileDto } from '../dto/update-forum-public-profile.dto';
import { User } from 'src/users/entities/user.entity';
import * as fs from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import {
  forumAvatarDirectory,
  FORUM_AVATAR_URL_PREFIX,
} from '../forum-avatar-storage';
import { throwError } from 'src/common/utils';
import { HttpStatus } from 'src/common/utils/http-status';

@Injectable()
export class ForumPublicProfilesService {
  constructor(
    @InjectRepository(ForumPublicProfile)
    private readonly profilesRepo: Repository<ForumPublicProfile>,

    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
  ) {}

  async getMe(userId: number) {
    return this.getOrCreateProfile(userId);
  }

  async getByUserId(userId: number) {
    const profile = await this.profilesRepo.findOne({
      where: {
        userId,
        isForumEnabled: true,
      },
    });

    if (!profile) {
      throwError(
        HttpStatus.NOT_FOUND,
        'Forum profile not found',
        'Forum profile not found',
        'FORUM_PROFILE_NOT_FOUND',
      );
    }

    return profile;
  }

  async getOrCreateProfile(userId: number) {
    let profile = await this.profilesRepo.findOne({
      where: { userId },
    });

    if (profile) return profile;

    const user = await this.usersRepo.findOne({
      where: { id: userId },
    });

    if (!user) {
      throwError(
        HttpStatus.NOT_FOUND,
        'User not found',
        'User not found',
        'USER_NOT_FOUND',
      );
    }

    profile = this.profilesRepo.create({
      userId,
      displayName: user.name?.trim() || `User ${userId}`,
      usernameChangedAt: null,
      username: null,
      avatarUrl: null,
      bio: null,
      isForumEnabled: true,
      allowDirectMessages: true,
      isBanned: false,
      banReason: null,
    });

    return this.profilesRepo.save(profile);
  }

  async updateMe(userId: number, dto: UpdateForumPublicProfileDto) {
    const profile = await this.getOrCreateProfile(userId);

    const displayName = dto.displayName?.trim();
    const bio = dto.bio?.trim();
    const avatarUrl = dto.avatarUrl?.trim();

    const username = this.validateForumUsername(
      this.normalizeForumUsername(dto.username),
    );

    if (displayName !== undefined && !displayName) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Display name cannot be empty',
        'Display name cannot be empty',
        'DISPLAY_NAME_CANNOT_BE_EMPTY',
      );
    }

    if (username) {
      const existing = await this.profilesRepo.findOne({
        where: { username },
      });

      if (existing && existing.userId !== userId) {
        throwError(
          HttpStatus.BAD_REQUEST,
          'Username is already taken',
          'Username is already taken',
          'USERNAME_IS_ALREADY_TAKEN',
        );
      }
    }

    const usernameWasProvided = dto.username !== undefined;
    const nextUsername = usernameWasProvided ? username || null : undefined;

    let usernameChangedAtUpdate: Date | undefined;

    if (usernameWasProvided && nextUsername !== profile.username) {
      if (profile.usernameChangedAt) {
        const now = Date.now();
        const lastChanged = profile.usernameChangedAt.getTime();
        const days30 = 30 * 24 * 60 * 60 * 1000;

        if (now - lastChanged < days30) {
          const availableAt = new Date(lastChanged + days30);

          throwError(
            HttpStatus.BAD_REQUEST,
            'Username can be changed once every 30 days',
            `Username can be changed after ${availableAt.toISOString()}`,
            'USERNAME_CHANGE_TOO_SOON',
          );
        }
      }

      usernameChangedAtUpdate = new Date();
    }

    await this.profilesRepo.update(profile.id, {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(bio !== undefined ? { bio: bio || null } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl: avatarUrl || null } : {}),
      ...(dto.allowDirectMessages !== undefined
        ? { allowDirectMessages: dto.allowDirectMessages }
        : {}),
      ...(usernameWasProvided
        ? {
            username: nextUsername,
            ...(usernameChangedAtUpdate
              ? { usernameChangedAt: usernameChangedAtUpdate }
              : {}),
          }
        : {}),
    });

    return this.getOrCreateProfile(userId);
  }

  private normalizeForumUsername = (value?: string | null) => {
    if (value === undefined) return undefined;
    if (value === null) return null;

    return value.normalize('NFKC').trim().replace(/\s+/g, ' ');
  };

  private validateForumUsername = (username: string | null | undefined) => {
    if (username === undefined) return undefined;

    if (!username) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Forum nickname cannot be empty',
        'Forum nickname cannot be empty',
        'FORUM_NICKNAME_CANNOT_BE_EMPTY',
      );
    }

    if (username.length > 24) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Forum nickname is too long',
        'Forum nickname must be no longer than 24 characters',
        'FORUM_NICKNAME_TOO_LONG',
      );
    }

    if (!/^[\p{L}\p{N} _.-]+$/u.test(username)) {
      throwError(
        HttpStatus.BAD_REQUEST,
        'Forum nickname contains invalid characters',
        'Forum nickname may contain only letters, numbers, spaces, dots, hyphens and underscores',
        'FORUM_NICKNAME_INVALID_CHARACTERS',
      );
    }

    return username;
  };

  async updateSystemAvatar(userId: number, file: Express.Multer.File) {
    const user = await this.usersRepo.findOne({
      where: { id: userId, isSystem: true },
    });
    if (!user) throw new NotFoundException('SYSTEM_USER_NOT_FOUND');

    return this.saveValidatedAvatar(userId, file);
  }

  async saveValidatedAvatar(userId: number, file: Express.Multer.File) {
    // The controller validates the raster signature before any disk write.
    // Use a safe extension, never the supplied filename.
    const extension = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
    }[file.mimetype];
    if (!extension)
      throw new BadRequestException('FORUM_AVATAR_ONLY_IMAGES_ALLOWED');
    const filename = `${randomUUID()}${extension}`;
    await fs.mkdir(forumAvatarDirectory(), { recursive: true });
    await fs.writeFile(join(forumAvatarDirectory(), filename), file.buffer, {
      flag: 'wx',
    });
    return this.updateAvatar(userId, { ...file, filename });
  }

  async updateAvatar(userId: number, file: Express.Multer.File) {
    const newAvatarUrl = `${FORUM_AVATAR_URL_PREFIX}${file.filename}`;

    try {
      const profile = await this.getOrCreateProfile(userId);
      const oldAvatarUrl = profile.avatarUrl;

      await this.profilesRepo.update(profile.id, {
        avatarUrl: newAvatarUrl,
      });

      if (oldAvatarUrl) {
        await this.deleteLocalAvatarFile(oldAvatarUrl);
      }
    } catch (e) {
      await this.deleteLocalAvatarFile(newAvatarUrl);
      throw e;
    }
    // A read failure after persistence must not delete the now-current avatar.
    return this.getOrCreateProfile(userId);
  }

  private async deleteLocalAvatarFile(avatarUrl: string) {
    try {
      if (!avatarUrl.startsWith(FORUM_AVATAR_URL_PREFIX)) return;
      const filename = avatarUrl.slice(FORUM_AVATAR_URL_PREFIX.length);
      if (
        !filename ||
        filename === '.' ||
        filename === '..' ||
        /[/\\]/.test(filename)
      )
        return;

      // A profile can reference a seeded/shared URL. Keep files still in use.
      if (await this.profilesRepo.exists({ where: { avatarUrl } })) return;
      const filePath = join(forumAvatarDirectory(), filename);

      await fs.unlink(filePath);
    } catch (error: unknown) {
      const errorData =
        error && typeof error === 'object'
          ? (error as { code?: unknown; message?: unknown })
          : {};
      if (errorData.code === 'ENOENT') return;

      // Old-avatar cleanup is best effort; keep the newly saved profile.
    }
  }
}
