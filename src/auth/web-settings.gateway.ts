import { getForumNewCommentPushText } from '../push-notifications/utils/getForumNewCommentPushText';
import {
  forumCommentPublished,
  forumUnreadChanges,
} from '../forum/unread-changes';
import { ForumService } from '../forum/services/forum.service';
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
import {
  AiCreditCycleId,
  PlanGuard,
  EmbeddingIndexRoute,
  isCoveredJournalIndex,
} from '../ai/guards/plan.guard';
import { EmbeddingBatchService } from '../ai/embeddings/embedding-batch.service';
import { AiService } from '../ai/ai.service';
import type { WebDialogCapsule } from './web-entry.guard';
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
  community_changed: (change: { feed: boolean }) => void;
  forum_comment: (event: {
    topicId: string;
    commentId: string;
    reply: boolean;
    texts: Record<string, { title: string; body: string }>;
  }) => void;
  journal_changed: () => void;
};
type SessionData = {
  owner: number;
  deviceId: string;
  loadingForum?: boolean;
  loadingUnread?: boolean;
};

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
    private readonly forum: ForumService,
    private readonly aiService: AiService,
    private readonly sealEmbeddings?: EmbeddingBatchService,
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
      forumCommentPublished.subscribe(
        ({ userId, topicId, commentId, reply, authorName, topicTitle }) => {
          const room = String(userId);
          if (!namespace.adapter.rooms.has(room)) return;
          const texts = Object.fromEntries(
            ['uk', 'en', 'pl', 'de'].map((locale) => [
              locale,
              getForumNewCommentPushText({
                locale,
                isReplyToRecipient: reply,
                authorName,
                topicTitle,
              }),
            ]),
          );
          namespace
            .to(room)
            .emit('forum_comment', { topicId, commentId, reply, texts });
        },
      ),
    );
    this.changes.add(
      forumUnreadChanges.subscribe((id) => {
        (id === null ? namespace : namespace.to(String(id))).emit(
          'community_changed',
          { feed: id === null },
        );
      }),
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
  @SubscribeMessage('web_conversation')
  @SetMetadata('webConversation', true)
  @AiCreditCycleId('requestId')
  @UseGuards(WebEntryGuard, PlanGuard)
  conversation(
    @MessageBody() data: object,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    return this.ai.handleConversation(data, client);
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

  @SubscribeMessage('web_dialog_capsule')
  @SetMetadata('webDialogCapsule', true)
  @UseGuards(WebEntryGuard, PlanGuard)
  async extractWebDialog(
    @MessageBody() data: WebDialogCapsule,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    if (client.user?.id !== data.owner || client.disconnected)
      return { error: true };
    const {
      userText,
      assistantText,
      previousAssistantText,
      timezone,
      reviewSourceType,
    } = data;
    const { user, assistant } =
      await this.aiService.extractDialogMemoryCapsuleV2(data.owner, {
        sourceType: 'dialog',
        userText,
        assistantText,
        previousAssistantText,
        timezone,
        reviewSourceType,
      });
    return { user, assistant };
  }

  @SubscribeMessage('web_journal_index')
  @SetMetadata('webSealQuery', true)
  @EmbeddingIndexRoute()
  @UseGuards(WebEntryGuard, PlanGuard)
  async journalIndex(
    @MessageBody() data: { owner: number; content: string },
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    if (
      !this.sealEmbeddings ||
      client.disconnected ||
      client.user?.id !== data.owner ||
      data.content.length > 24000
    )
      return { error: true };
    const result = await this.sealEmbeddings.generate({
      userId: data.owner,
      texts: [data.content],
      indexingOnly: true,
      planCoversIndex: isCoveredJournalIndex(data),
    });
    return { vector: result.vectors[0] };
  }

  @SubscribeMessage('web_seal_query')
  @SetMetadata('webSealQuery', true)
  @UseGuards(WebEntryGuard, PlanGuard)
  async sealQuery(
    @MessageBody() data: { owner: number; content: string },
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    if (
      !this.sealEmbeddings ||
      client.disconnected ||
      client.user?.id !== data.owner
    )
      return { error: true };
    const settings = await this.users.getUserSettings(data.owner);
    if (!settings) return { error: true };
    const budget = await this.aiService.sealMemoryBudget(data.owner);
    const result = await this.sealEmbeddings.generate({
      userId: data.owner,
      texts: [data.content],
    });
    return {
      vector: result.vectors[0],
      budget,
      model: webModel(settings.aiModel),
    };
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

  @SubscribeMessage('web_forum_unread')
  async forumUnread(
    @MessageBody()
    input: { topicIds?: unknown; activeId?: unknown } | undefined,
    @ConnectedSocket()
    client: Socket<never, SettingsEvents, never, SessionData>,
  ) {
    if (client.data.loadingUnread) return { error: true };
    client.data.loadingUnread = true;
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
      const validId = (id: unknown): id is string =>
        typeof id === 'string' &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
      const active = input?.activeId;
      const ids = Array.isArray(input?.topicIds)
        ? input.topicIds.slice(0, 200).filter(validId)
        : [];
      if (validId(active)) ids.push(active);
      const [summary, totals, session] = await Promise.all([
        this.forum.getUnreadSummary(profile.id),
        this.forum.getPublishedTopicCounts(ids),
        validId(active)
          ? this.forum
              .getTopicUnreadSession(profile.id, active)
              .catch(() => null)
          : null,
      ]);
      return {
        totalUnreadCount: summary.totalUnreadCount,
        watchingUnreadCount: summary.watchingUnreadCount,
        topics: Object.entries(totals).map(([id, commentsCount]) => ({
          id,
          commentsCount,
          unreadCount: summary.unreadCountsByTopicId[id] ?? 0,
          isNew: !!summary.newByTopicId[id],
        })),
        session,
      };
    } catch {
      return { error: true };
    } finally {
      client.data.loadingUnread = false;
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
      (typeof category !== 'string' &&
        (!Array.isArray(category) ||
          !category.every((id): id is string => typeof id === 'string')))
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
      const selected: string[] =
        category === 'all'
          ? []
          : Array.isArray(category)
            ? category
            : [category];
      const allowed = new Set(categories.map((c) => c.id));
      if (
        selected.length > allowed.size ||
        selected.some((id) => !allowed.has(id))
      )
        return { error: true };
      const [summary, result] = await Promise.all([
        this.forum.getUnreadSummary(profile.id),
        this.topics.getTopics({
          userId: profile.id,
          sort: sort as ForumTopicsSort,
          showTopics: showTopics as ForumShowTopics,
          categories: [...new Set<string>(selected)],
          page,
          limit: 30,
        }),
      ]);
      return {
        categories: categories.map(({ id, title, slug, description }) => ({
          description,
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
            authorId,
            viewsCount,
            isEdited,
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
            unreadCount: summary.unreadCountsByTopicId[id] ?? 0,
            username:
              authorProfile?.username?.trim() || authorProfile?.displayName,
            unknown: !authorId || !authorProfile,
            avatarUrl: authorProfile?.avatarUrl,
            isNew: !!summary.newByTopicId[id],
            viewsCount,
            isEdited,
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
