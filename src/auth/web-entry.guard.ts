import { formatDateForPrompt } from '../common/utils/formatDateForPrompt';
import {
  CanActivate,
  ExecutionContext,
  forwardRef,
  Inject,
  Injectable,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UsersService } from '../users/users.service';
import { AiModel } from '../users/types/settings';
import { AuthenticatedSocket } from '../ai/types/socket';
import type { AiGateway } from '../ai/gateway/ai.gateway';
import { UserSession } from './entities/user-session.entity';
import { resolveWebSession } from './web-link.controller';

export function webToken(cookie?: string) {
  const prefix =
    (process.env.NODE_ENV === 'production' ? '__Host-' : '') +
    'nemory-web-session=';
  return cookie
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(prefix))
    ?.slice(prefix.length);
}

export type WebDialogCapsule = {
  owner: number;
  userText: string;
  assistantText: string;
  previousAssistantText?: string;
  timezone: string;
  reviewSourceType: 'dialog' | 'checkin_dialog';
};

export function validWebCapsule(data: WebDialogCapsule) {
  if (
    !data ||
    !Number.isSafeInteger(data.owner) ||
    !['dialog', 'checkin_dialog'].includes(data.reviewSourceType) ||
    typeof data.userText !== 'string' ||
    !data.userText.trim() ||
    data.userText.length > 12000 ||
    typeof data.assistantText !== 'string' ||
    !data.assistantText.trim() ||
    data.assistantText.length > 120000 ||
    (data.previousAssistantText !== undefined &&
      (typeof data.previousAssistantText !== 'string' ||
        data.previousAssistantText.length > 15000)) ||
    typeof data.timezone !== 'string' ||
    data.timezone.length > 64 ||
    Object.keys(data).some(
      (k) =>
        ![
          'owner',
          'userText',
          'assistantText',
          'previousAssistantText',
          'timezone',
          'reviewSourceType',
        ].includes(k),
    )
  )
    return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: data.timezone });
    return true;
  } catch {
    return false;
  }
}

function validRefs(ids: unknown) {
  return (
    ids === undefined ||
    (Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= 100 &&
      new Set(ids).size === ids.length &&
      ids.every(
        (id) =>
          typeof id === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            id,
          ),
      ))
  );
}

export type WebTurn = {
  mediaIds?: string[];
  snapshot?: {
    type: 'entry' | 'checkin';
    source: string;
    evidence: string[];
    locale?: string;
    askedAt?: number;
  };
  analysis?: boolean;
  checkin?: boolean;
  owner: number;
  content: string;
  entry: string;
  comment: string;
  timeZone: string;
  messages: {
    role: 'user' | 'assistant';
    text: string;
    createdAt?: number;
    mediaIds?: string[];
  }[];
};

const validTime = (value: number) =>
  Number.isSafeInteger(value) && value > 0 && value < 8640000000000000;
export function validTurn(turn: WebTurn) {
  // Do not accept a client-provided billing cycle, system prompts or raw media.
  if (
    !turn ||
    Object.keys(turn).some(
      (k) =>
        ![
          'snapshot',
          'analysis',
          'checkin',
          'owner',
          'content',
          'entry',
          'comment',
          'timeZone',
          'messages',
          'mediaIds',
        ].includes(k),
    ) ||
    (turn.checkin !== undefined &&
      (turn.checkin !== true || turn.analysis !== true)) ||
    !Number.isSafeInteger(turn.owner) ||
    typeof turn.content !== 'string' ||
    !validRefs(turn.mediaIds) ||
    (turn.analysis && turn.mediaIds !== undefined) ||
    (!turn.content.trim() && !turn.mediaIds?.length) ||
    (turn.analysis !== undefined && typeof turn.analysis !== 'boolean') ||
    turn.content.length > (turn.analysis ? 120000 : 12000) ||
    typeof turn.entry !== 'string' ||
    typeof turn.comment !== 'string' ||
    typeof turn.timeZone !== 'string' ||
    turn.timeZone.length > 80 ||
    !Array.isArray(turn.messages) ||
    turn.messages.length > (turn.snapshot ? 1024 : 20)
  )
    return false;
  if (turn.snapshot !== undefined) {
    const s = turn.snapshot;
    if (
      !s ||
      (s.locale !== undefined &&
        (typeof s.locale !== 'string' ||
          !/^[a-zA-Z0-9-]{1,35}$/.test(s.locale))) ||
      (s.askedAt !== undefined && !validTime(s.askedAt)) ||
      !['entry', 'checkin'].includes(s.type) ||
      (turn.analysis && (s.type === 'checkin') !== !!turn.checkin) ||
      typeof s.source !== 'string' ||
      !s.source.trim() ||
      s.source.length > 121000 ||
      (!turn.analysis && s.source !== turn.entry) ||
      !Array.isArray(s.evidence) ||
      s.evidence.length > 256 ||
      s.evidence.some((v) => typeof v !== 'string') ||
      s.evidence.join('').length > 120000
    )
      return false;
  }
  let length = turn.entry.length + turn.comment.length;
  for (const message of turn.messages) {
    if (
      !message ||
      (message.createdAt !== undefined && !validTime(message.createdAt)) ||
      !['user', 'assistant'].includes(message.role) ||
      !validRefs(message.mediaIds) ||
      (message.mediaIds !== undefined &&
        (message.role !== 'user' || turn.analysis)) ||
      typeof message.text !== 'string'
    )
      return false;
    length += message.text.length;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: turn.timeZone });
  } catch {
    return false;
  }
  return turn.analysis
    ? length === 0 && !turn.messages.length
    : length <= 120000;
}

export function entryPayload(
  turn: WebTurn,
  aiModel: AiModel,
  language?: string | null,
): Parameters<AiGateway['handleStreamAiDialog']>[0] {
  const locale = turn.snapshot?.locale || language || 'en';
  const timeZone = turn.timeZone;
  return {
    mode: turn.snapshot?.type === 'checkin' ? 'checkin_dialog' : 'dialog',
    ...(turn.snapshot
      ? {
          contextProtocol: 'memory_capsules_v2' as const,
          ...(turn.analysis
            ? {
                memoryContextJson: JSON.stringify({
                  protocol: 'memory_capsules_v2',
                  entryResponseContext: {
                    version: 1,
                    sourceType: turn.snapshot.type,
                    sourceMessage: {
                      role: 'user',
                      content: turn.snapshot.source,
                    },
                  },
                }),
              }
            : {}),
        }
      : {}),
    content: turn.content,
    ...(turn.mediaIds ? { mediaIds: turn.mediaIds } : {}),
    aiModel,
    mood: '',
    metrics: null,
    entryContent: { role: 'user', content: turn.entry },
    entryAiComment: turn.comment
      ? { role: 'assistant', content: turn.comment }
      : undefined,
    entryDialogs: turn.messages.map(({ role, text, createdAt, mediaIds }) => ({
      ...(mediaIds ? { mediaIds } : {}),
      role,
      content: turn.snapshot ? (role === 'user' ? 'Q: ' : 'A: ') + text : text,
      ...(turn.snapshot && createdAt && role === 'user'
        ? {
            timeContext: {
              timeZone,
              locale,
              nowLocalText: formatDateForPrompt(createdAt, timeZone),
            },
          }
        : {}),
    })),
    userMemory: { role: 'user', content: '' },
    assistantMemory: { role: 'assistant', content: '' },
    assistantCommitment: { role: 'assistant', content: '' },
    prompt: (turn.snapshot?.evidence ?? []).map((content) => ({
      role: 'user' as const,
      content,
    })),
    goalsPrompt: null,
    timeContext: {
      timeZone,
      locale,
      nowLocalText: turn.snapshot?.askedAt
        ? formatDateForPrompt(turn.snapshot.askedAt, timeZone)
        : new Date().toLocaleString(language || 'en', { timeZone }),
    },
  };
}

@Injectable()
export class WebEntryGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
  ) {}

  async canActivate(context: ExecutionContext) {
    const ws = context.switchToWs();
    const client = ws.getClient<AuthenticatedSocket>();
    const session = client.data as {
      owner?: number;
      deviceId?: string;
      used?: boolean;
    };
    const turn = ws.getData<WebTurn & { expectedUserId?: number }>();
    const handler = context.getHandler?.();
    const usesExpectedUserId =
      handler &&
      (Reflect.getMetadata('webPeriodic', handler) === true ||
        Reflect.getMetadata('webConversation', handler) === true);
    const capsule =
      handler && Reflect.getMetadata('webDialogCapsule', handler) === true;
    const sealQuery =
      handler && Reflect.getMetadata('webSealQuery', handler) === true;
    const owner = sealQuery
      ? turn &&
        typeof turn.content === 'string' &&
        turn.content.trim() &&
        turn.content.length <= 32000 &&
        Object.keys(turn).every((k) => k === 'owner' || k === 'content')
        ? turn.owner
        : undefined
      : capsule
        ? validWebCapsule(ws.getData<WebDialogCapsule>())
          ? turn.owner
          : undefined
        : usesExpectedUserId
          ? turn?.expectedUserId
          : validTurn(turn)
            ? turn.owner
            : undefined;
    if (session.used || !owner || owner !== session.owner) return false;
    session.used = true;
    try {
      const { where } = await resolveWebSession(
        webToken(client.handshake.headers.cookie),
        this.jwt,
        this.users,
        this.devices,
      );
      if (where.userId !== owner || where.deviceId !== session.deviceId)
        return false;
      const user = await this.users.findById(where.userId);
      if (!user || client.disconnected) return false;
      client.user = user;
      client.data.platform = 'web';
      return true;
    } catch {
      return false;
    }
  }
}
