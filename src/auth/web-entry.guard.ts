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

export type WebTurn = {
  analysis?: boolean;
  checkin?: boolean;
  owner: number;
  content: string;
  entry: string;
  comment: string;
  timeZone: string;
  messages: { role: 'user' | 'assistant'; text: string }[];
};

export function validTurn(turn: WebTurn) {
  // Do not accept a client-provided billing cycle, system prompts or media.
  if (
    !turn ||
    Object.keys(turn).some(
      (k) =>
        ![
          'analysis',
          'checkin',
          'owner',
          'content',
          'entry',
          'comment',
          'timeZone',
          'messages',
        ].includes(k),
    ) ||
    (turn.checkin !== undefined &&
      (turn.checkin !== true || turn.analysis !== true)) ||
    !Number.isSafeInteger(turn.owner) ||
    typeof turn.content !== 'string' ||
    !turn.content.trim() ||
    (turn.analysis !== undefined && typeof turn.analysis !== 'boolean') ||
    turn.content.length > (turn.analysis ? 120000 : 12000) ||
    typeof turn.entry !== 'string' ||
    typeof turn.comment !== 'string' ||
    typeof turn.timeZone !== 'string' ||
    turn.timeZone.length > 80 ||
    !Array.isArray(turn.messages) ||
    turn.messages.length > 20
  )
    return false;
  let length = turn.entry.length + turn.comment.length;
  for (const message of turn.messages) {
    if (
      !message ||
      !['user', 'assistant'].includes(message.role) ||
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
  const locale = language || 'en';
  const timeZone = turn.timeZone;
  return {
    mode: 'dialog',
    content: turn.content,
    aiModel,
    mood: '',
    metrics: null,
    entryContent: { role: 'user', content: turn.entry },
    entryAiComment: turn.comment
      ? { role: 'assistant', content: turn.comment }
      : undefined,
    entryDialogs: turn.messages.map(({ role, text }) => ({
      role,
      content: text,
    })),
    userMemory: { role: 'user', content: '' },
    assistantMemory: { role: 'assistant', content: '' },
    assistantCommitment: { role: 'assistant', content: '' },
    prompt: [],
    goalsPrompt: null,
    timeContext: {
      timeZone,
      locale,
      nowLocalText: new Date().toLocaleString(locale, { timeZone }),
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
    const periodic =
      handler && Reflect.getMetadata('webPeriodic', handler) === true;
    const owner = periodic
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
