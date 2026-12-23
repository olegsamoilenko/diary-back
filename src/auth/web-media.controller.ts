import {
  BadRequestException,
  CanActivate,
  Controller,
  ExecutionContext,
  forwardRef,
  Inject,
  Injectable,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Request } from 'express';
import { MediaAnalysisService } from '../ai/media/media-analysis.service';
import { MEDIA_POLICY } from '../ai/media/media-policy';
import { UsersService } from '../users/users.service';
import { UserSession } from './entities/user-session.entity';
import { resolveWebSession, webModel } from './web-link.controller';
import { webToken } from './web-entry.guard';

type MediaRequest = Request & { mediaOwner: number };
@Injectable()
export class WebMediaGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<MediaRequest>();
    const origin =
      process.env.WEB_ORIGIN ??
      (process.env.NODE_ENV === 'production'
        ? 'https://app.nemoryai.com'
        : 'http://127.0.0.1:5173');
    if (req.headers.origin !== origin) return false;
    const { profile } = await resolveWebSession(
      webToken(req.headers.cookie),
      this.jwt,
      this.users,
      this.devices,
    );
    if (String(profile.id) !== req.headers['x-nemory-owner']) return false;
    req.mediaOwner = profile.id;
    return true;
  }
}
@Controller('web-link/dialog-media')
@UseGuards(WebMediaGuard)
export class WebMediaController {
  constructor(
    private readonly media: MediaAnalysisService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
  ) {}
  @Post()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: MEDIA_POLICY.maxUploadBytes,
        files: 1,
        fields: 1,
        fieldSize: 64,
      },
    }),
  )
  async upload(
    @Req() req: MediaRequest,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const kind = file?.mimetype.split('/')[0];
    const id: unknown = (req.body as { id?: unknown })?.id;
    if (
      !file &&
      typeof id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      const settings = await this.users.getUserSettings(req.mediaOwner);
      if (!settings) throw new BadRequestException();
      return this.media.status(req.mediaOwner, id, webModel(settings.aiModel));
    }
    if (
      !file ||
      typeof id !== 'string' ||
      (kind !== 'image' && kind !== 'video' && kind !== 'audio')
    )
      throw new BadRequestException('MEDIA_TYPE_MISMATCH');
    const settings = await this.users.getUserSettings(req.mediaOwner);
    if (!settings) throw new BadRequestException();
    return this.media.upload(
      req.mediaOwner,
      id,
      kind,
      webModel(settings.aiModel),
      file.buffer,
    );
  }
}
