import { Inject, forwardRef } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { WebSocketGateway } from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { Repository } from 'typeorm';
import { Subscription } from 'rxjs';
import { UsersService } from '../users/users.service';
import { UserSession } from './entities/user-session.entity';
import { resolveWebSession } from './web-link.controller';

type SettingsEvents = {
  settings_changed: () => void;
  journal_changed: () => void;
};
type SessionData = { owner: number; deviceId: string };

// Same Socket.IO server as mobile. Browser sessions receive invalidations only.
@WebSocketGateway({ namespace: '/web-settings' })
export class WebSettingsGateway {
  constructor(
    private readonly jwt: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly users: UsersService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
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
      const prefix = (production ? '__Host-' : '') + 'nemory-web-session=';
      const token = client.handshake.headers.cookie
        ?.split(';')
        .map((v) => v.trim())
        .find((v) => v.startsWith(prefix))
        ?.slice(prefix.length);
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
  onModuleDestroy() {
    this.changes?.unsubscribe();
  }
}
