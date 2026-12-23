import { it, expect, jest } from '@jest/globals';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { WebForumTopicsController } from './web-forum-topics.controller';
import { WebMediaGuard } from './web-media.controller';
jest.mock('./web-media.controller', () => ({ WebMediaGuard: class {} }));
jest.mock('../forum/services/forum-user-restrictions.service', () => ({
  ForumUserRestrictionsService: class {},
}));
jest.mock('../forum/services/forum-topics.service', () => ({
  ForumTopicsService: class {},
}));
jest.mock('../forum/services/forum-comments.service', () => ({
  ForumCommentsService: class {},
}));
jest.mock('../forum/services/forum-topic-read-states.service', () => ({
  ForumTopicReadStatesService: class {},
}));
jest.mock('../forum/services/forum-topic-watchers.service', () => ({
  ForumTopicWatchersService: class {},
}));
jest.mock('../forum/services/forum-bookmarks.service', () => ({
  ForumBookmarksService: class {},
}));
jest.mock('../forum/services/forum-reports.service', () => ({
  ForumReportsService: class {},
}));
jest.mock('../forum/services/forum-reactions.service', () => ({
  ForumReactionsService: class {},
}));
jest.mock('../forum-translations/forum-translations.service', () => ({
  ForumTranslationsService: class {},
}));
const req = { mediaOwner: 7 };
function setup() {
  const topic = {
    id: 't',
    authorId: 7,
    author: { email: 'hidden' },
    authorProfile: { username: 'N', avatarUrl: '/a', bio: 'hidden' },
    status: 'published',
    content: 'Visible',
  };
  const deps = [
    {
      getTopicById: jest.fn(async () => ({
        topic,
        comments: [
          { ...topic, id: 'c', status: 'removed_by_author', content: 'hidden' },
        ],
      })),
      createTopic: jest.fn(async () => ({ id: 'created', authorId: 7 })),
      updateTopic: jest.fn(),
      deleteTopic: jest.fn(),
    },
    {
      markTopicViewed: jest.fn(),
      getTopicUnreadSession: jest.fn(async () => ({
        unreadCommentIds: ['c'],
        unreadReplyCommentIds: [],
      })),
    },
    {
      visibleTopicAuthor: jest.fn(async () => 7),
      visibleTopicComment: jest.fn(async () => ({ parentCommentId: null })),
      getRootCommentsBeforePage: jest.fn(async () => ({ comments: [] })),
      getRootCommentsPage: jest.fn(async () => ({ comments: [] })),
      getRepliesBeforePage: jest.fn(async () => ({ comments: [] })),
      getRepliesPage: jest.fn(async () => ({ comments: [] })),
      getCommentContext: jest.fn(async () => ({ comments: [] })),
      getTopicComments: jest.fn(async () => [
        { ...topic, id: 'c', status: 'removed_by_author', content: 'hidden' },
      ]),
      createComment: jest.fn(async () => ({ id: 'new' })),
      updateComment: jest.fn(),
      softDeleteComment: jest.fn(),
      markCommentRead: jest.fn(),
    },
    { markTopicAsRead: jest.fn() },
    { watchTopic: jest.fn(), unwatchTopic: jest.fn() },
    { toggleBookmark: jest.fn() },
    { toggleReaction: jest.fn() },
    { createReport: jest.fn() },
    { translateManyAndCache: jest.fn() },
    { isUserRestricted: jest.fn() },
  ] as const;
  return {
    api: new WebForumTopicsController(
      ...(deps as unknown as ConstructorParameters<
        typeof WebForumTopicsController
      >),
    ),
    deps,
  };
}
it('publishes through the mobile service as the paired owner and returns only the id', async () => {
  const { api, deps } = setup();
  await api.postingStatus(req);
  expect(deps[9].isUserRestricted).toHaveBeenCalledWith(7);
  const topic = {
    title: 'Topic',
    content: 'Test discussion',
    categoryId: 'c',
    type: 'discussion',
  } as Parameters<typeof api.create>[1];
  await expect(api.create(req, topic)).resolves.toEqual({ id: 'created' });
  expect(deps[0].createTopic).toHaveBeenCalledWith(7, topic);
});
it('projects visible data and guards the paired owner', async () => {
  const { api, deps } = setup();
  expect(
    Reflect.getMetadata(GUARDS_METADATA, WebForumTopicsController),
  ).toContain(WebMediaGuard);
  const data = await api.view(req, 't', true);
  expect(data.topic).toMatchObject({
    own: true,
    username: 'N',
    avatarUrl: '/a',
  });
  expect(deps[2].getTopicComments).not.toHaveBeenCalled();
  expect(data.comments[0].content).toBe('');
  expect(JSON.stringify(data)).not.toContain('hidden');
  await api.view(req, 't', false);
  expect(deps[1].markTopicViewed).toHaveBeenCalledTimes(1);
});
it('routes actions by session owner and denies unknown actions', async () => {
  const { api, deps: d } = setup();
  for (const [key, method] of [
    ['bookmark', d[5].toggleBookmark],
    ['watch', d[4].watchTopic],
    ['unwatch', d[4].unwatchTopic],
    ['read', d[3].markTopicAsRead],
    ['comment-read', d[2].markCommentRead],
    ['delete', d[0].deleteTopic],
    ['comment-delete', d[2].softDeleteComment],
  ] as const) {
    await api.action(req, 't', key);
    expect(method).toHaveBeenCalledWith(7, 't');
  }
  await expect(api.action(req, 't', 'invalid')).rejects.toThrow();
  for (const action of ['like', 'comment-like']) {
    await api.action(req, 't', action);
    expect(d[6].toggleReaction).toHaveBeenLastCalledWith(7, {
      targetId: 't',
      targetType: action === 'like' ? 'topic' : 'comment',
      reactionType: 'like',
    });
  }
});
it('uses existing moderation, reply, editing, translation and report services', async () => {
  const { api, deps: d } = setup();
  const dto = { content: 'answer', parentCommentId: 'c' };
  await expect(api.comment(req, 't', dto)).resolves.toEqual({ id: 'new' });
  expect(d[2].createComment).toHaveBeenCalledWith(7, 't', dto);
  await api.editComment(req, 'c', { content: 'edited' });
  await api.edit(req, 't', { title: 'edited' });
  expect(d[2].updateComment).toHaveBeenCalledWith(7, 'c', {
    content: 'edited',
  });
  expect(d[0].updateTopic).toHaveBeenCalledWith(7, 't', { title: 'edited' });
  const report = {
    targetType: 'topic',
    targetId: 't',
    reason: 'spam',
    details: null,
  } as any;
  await expect(api.report(req, 'other', report)).rejects.toThrow();
  await api.report(req, 't', report);
  expect(d[7].createReport).toHaveBeenCalledWith(7, report);
  await expect(api.translate(req, 't', 'uk', 'c')).rejects.toThrow();
  await api.translate(req, 't', 'uk');
  expect(d[8].translateManyAndCache).toHaveBeenCalledTimes(1);
});

it('pages in both directions with Android limits and scopes jumps to this topic', async () => {
  const { api, deps } = setup();
  const svc = deps[2];
  const parentId = 'dcff3609-9163-4b59-83ce-79a4be71fd41';
  for (const direction of ['before', 'after']) {
    const before = direction === 'before';
    await api.page(req, 't', { direction, cursor: 'cursor' });
    expect(
      before ? svc.getRootCommentsBeforePage : svc.getRootCommentsPage,
    ).toHaveBeenCalledWith({
      topicId: 't',
      userId: 7,
      cursor: 'cursor',
      rootLimit: before ? 10 : 5,
      replyPreviewLimit: 5,
    });
    await api.page(req, 't', { direction, cursor: 'cursor', parentId });
    expect(
      before ? svc.getRepliesBeforePage : svc.getRepliesPage,
    ).toHaveBeenCalledWith({
      parentId,
      userId: 7,
      cursor: 'cursor',
      limit: 10,
    });
  }
  await api.page(req, 't', { direction: 'context', target: parentId });
  expect(svc.getCommentContext).toHaveBeenCalledWith({
    userId: 7,
    commentId: parentId,
    rootAroundLimit: 5,
    repliesAroundLimit: 5,
    replyPreviewLimit: 5,
  });
  svc.visibleTopicComment.mockResolvedValueOnce(null as any);
  await expect(
    api.page(req, 'other', { direction: 'context', target: parentId }),
  ).rejects.toThrow();
  expect(svc.getCommentContext).toHaveBeenCalledTimes(1);
});
