import { Inject, forwardRef, UseGuards, SetMetadata } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import {
  WebSocketGateway,
  SubscribeMessage,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { Repository } from 'typeorm';
import { Subscription } from 'rxjs';
import { UsersService } from '../users/users.service';
import { UserSession } from './entities/user-session.entity';
import { AiCreditCycleId, PlanGuard } from '../ai/guards/plan.guard';
import { AiGateway } from '../ai/gateway/ai.gateway';
import { AuthenticatedSocket } from '../ai/types/socket';
import {
  WebEntryGuard,
  entryPayload,
  WebTurn,
  webToken,
} from './web-entry.guard';
import { resolveWebSession, webModel } from './web-link.controller';

import { ForumTopicsService } from '../forum/services/forum-topics.service';
import { ForumCategoriesService } from '../forum/services/forum-categories.service';
import { ForumTopicsSort } from '../forum/types/forum-topics-sort.enum';
import { ForumShowTopics } from '../forum/types/forum-show-topics.enum';

type SettingsEvents = {
  settings_changed: () => void;
  journal_changed: () => void;
};
type SessionData = { owner: number; deviceId: string; loadingForum?: boolean };

// Same Socket.IO server as mobile. Revalidate the web session before reading topics or sending AI requests.
@WebSocketGateway({ namespace: '/web-settings' })
export class WebSettingsGateway {
  constructor(
    private readonly jwt: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
    private readonly ai: AiGateway,
    private readonly topics: ForumTopicsService,
    private readonly categories: ForumCategoriesService,
  ) {}
  private changes?: Subscription;
  afterInit(namespace: Namespace<never, SettingsEvents, never, SessionData>) {
    namespace.use((client, next) => {
      const production = process.env.NODE_ENV === 'production';
      const origin =
        process.env.WEB_ORIGIN ??
        (production ? 'https://app.nemoryai.com' : 'http://127.0.0.1:5173');
      if (client.handshake.headers.origin !== origin)
        return next(new Error('Forbidden'));
      const token = webToken(client.handshake.headers.cookie);
      void resolveWebSession(token, this.jwt, this.users, this.devices).then(
        ({ profile, where }) => {
          client.data.owner = profile.id;
          client.data.deviceId = where.deviceId;
          next();
        },
        () => next(new Error('Session unavailable')),
      );
    });
    this.changes = this.users.settingsChanged.subscribe((id) =>
      namespace.to(String(id)).emit('settings_changed'),
    );
    this.changes.add(
      this.users.journalChanged.subscribe((id) => {
        (id === null ? namespace : namespace.to(String(id))).emit(
          'journal_changed',
        );
      }),
    );
    this.changes.add(
      this.users.credentialsChanged.subscribe((id) => {
        const room = namespace.to(String(id));
        room.emit('settings_changed');
        room.disconnectSockets(true);
      }),
    );
    this.changes.add(
      this.users.deviceDisconnected.subscribe(({ userId, deviceId }) => {
        const room = namespace.to(`device:${userId}:${deviceId}`);
        room.emit('settings_changed');
        room.disconnectSockets(true);
      }),
    );
  }
  async handleConnection(
    client: Socket<never, SettingsEvents, never, SessionData>,
  ) {
    await client.join(String(client.data.owner));
    await client.join(`device:${client.data.owner}:${client.data.deviceId}`);
    client.emit('settings_changed');
    client.emit('journal_changed');
  }
  @SubscribeMessage('web_periodic_analysis')
  @SetMetadata('webPeriodic', true)
  @AiCreditCycleId('requestId')
  @UseGuards(WebEntryGuard, PlanGuard)
  generatePeriod(
    @MessageBody() data: object,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    return this.ai.handlePeriodicAnalysis(data, client);
  }

  @SubscribeMessage('web_entry_dialog')
  @UseGuards(WebEntryGuard, PlanGuard)
  async continueEntry(
    @MessageBody() turn: WebTurn,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    const settings = await this.users.getUserSettings(turn.owner);
    if (!settings || client.user?.id !== turn.owner || client.disconnected) {
      client.emit(
        turn.checkin
          ? 'ai_stream_checkin_error'
          : turn.analysis
            ? 'ai_stream_comment_error'
            : 'ai_stream_dialog_error',
        { statusMessage: 'unavailable' },
      );
      return;
    }
    const data = entryPayload(turn, webModel(settings.aiModel), settings.lang);
    if (turn.analysis) {
      const request = {
        ...data,
        generateShortReflection: settings.shortAiReflectionEnabled === true,
      };
      if (turn.checkin) await this.ai.handleStreamAiCheckin(request, client);
      else await this.ai.handleStreamAiComment(request, client);
    } else {
      await this.ai.handleStreamAiDialog(data, client);
    }
  }

  @SubscribeMessage('web_forum_topics')
  async forumTopics(
    @MessageBody() input: unknown,
    @ConnectedSocket()
    client: Socket<never, SettingsEvents, never, SessionData>,
  ) {
    if (!input || typeof input !== 'object' || client.data.loadingForum)
      return { error: true };
    const { sort, showTopics, category, page } = input as Record<
      string,
      unknown
    >;
    if (
      !Object.values(ForumTopicsSort).includes(sort as ForumTopicsSort) ||
      !Object.values(ForumShowTopics).includes(showTopics as ForumShowTopics) ||
      typeof page !== 'number' ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > 1000 ||
      typeof category !== 'string'
    )
      return { error: true };
    client.data.loadingForum = true;
    try {
      const { profile, where } = await resolveWebSession(
        webToken(client.handshake.headers.cookie),
        this.jwt,
        this.users,
        this.devices,
      );
      if (
        profile.id !== client.data.owner ||
        where.deviceId !== client.data.deviceId ||
        client.disconnected
      )
        return { error: true };
      const categories = await this.categories.findAllActive();
      if (category !== 'all' && !categories.some((c) => c.id === category))
        return { error: true };
      const result = await this.topics.getTopics({
        userId: profile.id,
        sort: sort as ForumTopicsSort,
        showTopics: showTopics as ForumShowTopics,
        categories: category === 'all' ? [] : [category],
        page,
        limit: 30,
      });
      return {
        categories: categories.map(({ id, title, slug }) => ({
          id,
          title,
          slug,
        })),
        hasMore: result.hasMore,
        items: result.items.map(
          ({
            id,
            title,
            content,
            categoryId,
            createdAt,
            authorProfile,
            type,
            commentsCount,
            likesCount,
            isUnread,
          }) => ({
            id,
            title,
            content,
            categoryId,
            createdAt,
            username: authorProfile?.username,
            type,
            commentsCount,
            likesCount,
            isUnread,
          }),
        ),
      };
    } catch {
      return { error: true };
    } finally {
      client.data.loadingForum = false;
    }
  }

  onModuleDestroy() {
    this.changes?.unsubscribe();
  }
}
