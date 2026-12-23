import { isUUID } from 'class-validator';
import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { WebMediaGuard } from './web-media.controller';
import { ForumTopicsService } from '../forum/services/forum-topics.service';
import { ForumService } from '../forum/services/forum.service';
import { ForumCommentsService } from '../forum/services/forum-comments.service';
import { ForumTopicReadStatesService } from '../forum/services/forum-topic-read-states.service';
import { ForumTopicWatchersService } from '../forum/services/forum-topic-watchers.service';
import { ForumBookmarksService } from '../forum/services/forum-bookmarks.service';
import { ForumReportsService } from '../forum/services/forum-reports.service';
import { ForumReactionsService } from '../forum/services/forum-reactions.service';
import { ForumTranslationsService } from '../forum-translations/forum-translations.service';
import { ForumTranslationTargetType as TextType } from '../forum-translations/entities/forum-translation.entity';
import { ForumReactionTargetType as Target } from '../forum/types/forum-reaction-target-type.enum';
import { ForumReactionType } from '../forum/types/forum-reaction-type.enum';
import { ForumReportTargetType } from '../forum/types/forum-report-target-type.enum';
import { ForumUserRestrictionsService } from '../forum/services/forum-user-restrictions.service';
import { CreateForumTopicDto } from '../forum/dto/create-forum-topic.dto';
import { CreateForumCommentDto } from '../forum/dto/create-forum-comment.dto';
import { UpdateForumCommentDto } from '../forum/dto/update-forum-comment.dto';
import { UpdateForumTopicDto } from '../forum/dto/update-forum-topic.dto';
import { CreateForumReportDto } from '../forum/dto/create-forum-report.dto';
import { ForumContentStatus } from '../forum/types/forum-content-status.enum';
import type { ForumComment } from '../forum/entities/forum-comment.entity';
import type { ForumTopic } from '../forum/entities/forum-topic.entity';

type Session = { mediaOwner: number };
function postFields(
  post: (ForumTopic | ForumComment) & { likedByMe: boolean },
  owner: number,
) {
  const {
    id,
    authorId,
    authorProfile,
    createdAt,
    editedAt,
    isEdited,
    likesCount,
    likedByMe,
    status,
    content,
  } = post;
  return {
    id,
    createdAt,
    editedAt,
    isEdited,
    likesCount,
    likedByMe,
    status,
    own: authorId === owner,
    content: status === ForumContentStatus.PUBLISHED ? content : '',
    unknown: !authorId || !authorProfile,
    username: authorProfile?.username?.trim(),
    avatarUrl: authorProfile?.avatarUrl,
  };
}

type CommentPage = {
  comments: (ForumComment & { likedByMe: boolean })[];
  rootPagination?: object;
  repliesPaginationByParentId?: object;
  cursor?: string | null;
  beforeCursor?: string | null;
  hasMoreBefore?: boolean;
  hasMore?: boolean;
};

function projectPage(page: CommentPage, user: number, authorId: number | null) {
  const {
    comments,
    rootPagination,
    repliesPaginationByParentId,
    cursor,
    beforeCursor,
    hasMoreBefore,
    hasMore,
  } = page;
  return {
    rootPagination,
    repliesPaginationByParentId,
    cursor,
    beforeCursor,
    hasMoreBefore,
    hasMore,
    comments: comments.map((item) => ({
      ...postFields(item, user),
      parentCommentId: item.parentCommentId,
      replyToCommentId: item.replyToCommentId,
      replyUsername: item.replyToComment?.authorProfile?.username?.trim(),
      author: !!item.authorId && item.authorId === authorId,
    })),
  };
}

@Controller('web-link/forum-profile/topics')
@UseGuards(WebMediaGuard)
export class WebForumTopicsController {
  constructor(
    private topics: ForumTopicsService,
    private forum: ForumService,
    private comments: ForumCommentsService,
    private reads: ForumTopicReadStatesService,
    private watches: ForumTopicWatchersService,
    private bookmarks: ForumBookmarksService,
    private reactions: ForumReactionsService,
    private reports: ForumReportsService,
    private translations: ForumTranslationsService,
    private restrictions: ForumUserRestrictionsService,
  ) {}

  @Post('posting-status')
  @Header('Cache-Control', 'no-store')
  postingStatus(@Req() { mediaOwner: user }: Session) {
    return this.restrictions.isUserRestricted(user);
  }

  @Post()
  async create(
    @Req() { mediaOwner: user }: Session,
    @Body() dto: CreateForumTopicDto,
  ) {
    const topic = await this.topics.createTopic(user, dto);
    return { id: topic.id };
  }

  @Post(':id/view')
  @Header('Cache-Control', 'no-store')
  async view(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('opening') opening: boolean,
  ) {
    const page = await this.topics.getTopicById(id, user);
    const { topic } = page;
    if (opening) await this.forum.markTopicViewed(user, id);
    const session = await this.forum.getTopicUnreadSession(user, id);
    const {
      title,
      type,
      categoryId,
      viewsCount,
      commentsCount,
      isLocked,
      isBookmark,
      isWatching,
    } = topic;
    return {
      topic: {
        ...postFields(topic, user),
        title,
        type,
        categoryId,
        viewsCount,
        commentsCount,
        isLocked,
        isBookmark,
        isWatching,
      },
      ...projectPage(page, user, topic.authorId),
      unread: session.unreadCommentIds,
      replies: session.unreadReplyCommentIds,
    };
  }

  @Post(':id/page')
  @Header('Cache-Control', 'no-store')
  async page(
    @Req() { mediaOwner: userId }: Session,
    @Param('id', ParseUUIDPipe) topicId: string,
    @Body()
    body: {
      direction?: string;
      cursor?: string;
      parentId?: string;
      target?: string;
    },
  ) {
    const { direction, cursor, parentId, target } = body ?? {};
    const before = direction === 'before';
    if (direction !== 'context' && !before && direction !== 'after')
      throw new BadRequestException();
    if (cursor != null && (typeof cursor !== 'string' || cursor.length > 512))
      throw new BadRequestException();
    const author = await this.comments.visibleTopicAuthor(topicId);
    const project = (page: CommentPage) => projectPage(page, userId, author);
    if (direction === 'context') {
      if (
        !target ||
        !isUUID(target) ||
        !(await this.comments.visibleTopicComment(topicId, userId, target))
      )
        throw new BadRequestException();
      return project(
        await this.comments.getCommentContext({
          userId,
          commentId: target,
          rootAroundLimit: 5,
          repliesAroundLimit: 5,
          replyPreviewLimit: 5,
        }),
      );
    }
    if (parentId != null) {
      if (!isUUID(parentId)) throw new BadRequestException();
      const parent = await this.comments.visibleTopicComment(
        topicId,
        userId,
        parentId,
      );
      if (!parent || parent.parentCommentId) throw new BadRequestException();
      const params = { parentId, userId, cursor, limit: 10 };
      return project(
        before
          ? await this.comments.getRepliesBeforePage(params)
          : await this.comments.getRepliesPage(params),
      );
    }
    if (!cursor) throw new BadRequestException();
    const params = {
      topicId,
      userId,
      cursor,
      rootLimit: before ? 10 : 5,
      replyPreviewLimit: 5,
    };
    return project(
      before
        ? await this.comments.getRootCommentsBeforePage(params)
        : await this.comments.getRootCommentsPage(params),
    );
  }

  @Post(':id/action')
  async action(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('action') action: string,
  ) {
    switch (action) {
      case 'watch':
        await this.watches.watchTopic(user, id);
        break;
      case 'unwatch':
        await this.watches.unwatchTopic(user, id);
        break;
      case 'bookmark':
        await this.bookmarks.toggleBookmark(user, id);
        break;
      case 'read':
        await this.reads.markTopicAsRead(user, id);
        break;
      case 'comment-read':
        await this.comments.markCommentRead(user, id);
        break;
      case 'like':
      case 'comment-like':
        await this.reactions.toggleReaction(user, {
          targetType: action === 'like' ? Target.TOPIC : Target.COMMENT,
          targetId: id,
          reactionType: ForumReactionType.LIKE,
        });
        break;
      case 'delete':
        await this.topics.deleteTopic(user, id);
        break;
      case 'comment-delete':
        await this.comments.softDeleteComment(user, id);
        break;
      default:
        throw new BadRequestException();
    }
    return { success: true };
  }
  @Post(':id/comment')
  async comment(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateForumCommentDto,
  ) {
    const result = await this.comments.createComment(user, id, dto);
    return { id: result.id };
  }
  @Post(':id/edit-comment')
  async editComment(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateForumCommentDto,
  ) {
    await this.comments.updateComment(user, id, dto);
    return { success: true };
  }
  @Post(':id/edit')
  async edit(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateForumTopicDto,
  ) {
    await this.topics.updateTopic(user, id, dto);
    return { success: true };
  }
  @Post(':id/report')
  async report(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateForumReportDto,
  ) {
    if (
      dto.targetId !== id ||
      ![ForumReportTargetType.TOPIC, ForumReportTargetType.COMMENT].includes(
        dto.targetType,
      )
    )
      throw new BadRequestException();
    await this.reports.createReport(user, dto);
    return { success: true };
  }
  @Post(':id/translate')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async translate(
    @Req() { mediaOwner: user }: Session,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('targetLang') targetLang: string,
    @Body('commentId') commentId?: string,
  ) {
    if (!['uk', 'en', 'pl', 'de'].includes(targetLang))
      throw new BadRequestException();
    if (commentId) {
      if (!isUUID(commentId)) throw new BadRequestException();
      await this.comments.visibleTopicAuthor(id);
      const comment = await this.comments.visibleTopicComment(
        id,
        user,
        commentId,
      );
      if (!comment || comment.status !== ForumContentStatus.PUBLISHED)
        throw new BadRequestException();
      return this.translations.translateManyAndCache({
        targetLang,
        items: [
          {
            targetType: TextType.COMMENT_CONTENT,
            targetId: commentId,
            text: comment.content,
          },
        ],
      });
    }
    const { topic } = await this.topics.getTopicById(id, user);
    return this.translations.translateManyAndCache({
      targetLang,
      items: [
        { targetType: TextType.TOPIC_TITLE, targetId: id, text: topic.title },
        {
          targetType: TextType.TOPIC_CONTENT,
          targetId: id,
          text: topic.content,
        },
      ],
    });
  }
}
