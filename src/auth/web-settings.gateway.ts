import { Inject, forwardRef, UseGuards } from '@nestjs/common';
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
import { PlanGuard } from '../ai/guards/plan.guard';
import { AiGateway } from '../ai/gateway/ai.gateway';
import { AuthenticatedSocket } from '../ai/types/socket';
import {
  WebEntryGuard,
  entryPayload,
  WebTurn,
  webToken,
} from './web-entry.guard';
import { resolveWebSession, webModel } from './web-link.controller';

type SettingsEvents = {
  settings_changed: () => void;
  journal_changed: () => void;
};
type SessionData = { owner: number; deviceId: string };

// Same Socket.IO server as mobile. Only the guarded text dialog accepts browser input.
@WebSocketGateway({ namespace: '/web-settings' })
export class WebSettingsGateway {
  constructor(
    private readonly jwt: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
    private readonly ai: AiGateway,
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
  @SubscribeMessage('web_entry_dialog')
  @UseGuards(WebEntryGuard, PlanGuard)
  async continueEntry(
    @MessageBody() turn: WebTurn,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    const settings = await this.users.getUserSettings(turn.owner);
    if (!settings || client.user?.id !== turn.owner || client.disconnected) {
      client.emit('ai_stream_dialog_error', { statusMessage: 'unavailable' });
      return;
    }
    const data = entryPayload(turn, webModel(settings.aiModel), settings.lang);
    if (turn.analysis) {
      await this.ai.handleStreamAiComment(
        {
          ...data,
          generateShortReflection: settings.shortAiReflectionEnabled === true,
        },
        client,
      );
    } else {
      await this.ai.handleStreamAiDialog(data, client);
    }
  }

  onModuleDestroy() {
    this.changes?.unsubscribe();
  }
}
