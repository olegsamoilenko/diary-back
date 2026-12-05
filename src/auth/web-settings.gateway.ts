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
  afterInit(namespace: Namespace) {
    namespace.use(async (client, next) => {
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
      try {
        const { profile } = await resolveWebSession(
          token,
          this.jwt,
          this.users,
          this.devices,
        );
        client.data.owner = profile.id;
        next();
      } catch {
        next(new Error('Session unavailable'));
      }
    });
    this.changes = this.users.settingsChanged.subscribe((id) =>
      namespace.to(String(id)).emit('settings_changed'),
    );
  }
  async handleConnection(client: Socket) {
    await client.join(String(client.data.owner));
    client.emit('settings_changed');
  }
  onModuleDestroy() {
    this.changes?.unsubscribe();
  }
}
