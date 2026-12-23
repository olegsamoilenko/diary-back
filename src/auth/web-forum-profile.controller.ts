import { ForumTopicReadStatesService } from '../forum/services/forum-topic-read-states.service';
import {
  BadRequestException,
  Body,
  Controller,
  Header,
  ParseFilePipeBuilder,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { WebMediaGuard } from './web-media.controller';
import { ForumPublicProfilesService } from '../forum/services/forum-public-profiles.service';
import { FORUM_AVATAR_MAX_BYTES } from '../forum/forum-avatar-storage';

type OwnerRequest = { mediaOwner: number };
function visible({
  username,
  avatarUrl,
}: {
  username: string | null;
  avatarUrl: string | null;
}) {
  return { username, avatarUrl };
}

// Same origin, paired session and owner check as web attachments. Never accept an owner from the body.
@Controller('web-link/forum-profile')
@UseGuards(WebMediaGuard)
export class WebForumProfileController {
  constructor(
    private readonly profiles: ForumPublicProfilesService,
    private readonly reads: ForumTopicReadStatesService,
  ) {}

  @Post('mark-all-read')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  markAllRead(@Req() req: OwnerRequest) {
    return this.reads.markAllTopicsAsRead(req.mediaOwner);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async read(@Req() req: OwnerRequest) {
    return visible(await this.profiles.getMe(req.mediaOwner));
  }

  @Post('nickname')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async rename(@Req() req: OwnerRequest, @Body('username') username: unknown) {
    if (typeof username !== 'string') throw new BadRequestException();
    return visible(await this.profiles.updateMe(req.mediaOwner, { username }));
  }

  @Post('avatar')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('avatar', {
      storage: memoryStorage(),
      limits: { fileSize: FORUM_AVATAR_MAX_BYTES, files: 1, fields: 0 },
    }),
  )
  async avatar(
    @Req() req: OwnerRequest,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addFileTypeValidator({ fileType: /^image\/(png|jpeg|webp)$/ })
        .build(),
    )
    file: Express.Multer.File,
  ) {
    return visible(
      await this.profiles.saveValidatedAvatar(req.mediaOwner, file),
    );
  }
}
