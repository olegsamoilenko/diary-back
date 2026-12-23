import { Subject } from 'rxjs';

// A public change invalidates all summaries. Read and watch state belongs to one account.
export const forumUnreadChanges = new Subject<number | null>();

export const forumCommentPublished = new Subject<{
  userId: number;
  topicId: string;
  commentId: string;
  reply: boolean;
  authorName: string;
  topicTitle: string;
}>();
