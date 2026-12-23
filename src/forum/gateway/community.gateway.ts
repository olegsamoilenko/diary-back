import { forumUnreadChanges } from '../unread-changes';
import { Inject, forwardRef } from '@nestjs/common';
import { UsersService } from 'src/users/users.service';
import { authenticateSocket } from 'src/auth/socket-auth';
import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
} from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server } from 'socket.io';
import { AuthenticatedSocket } from 'src/ai/types';
import type { Subscription } from 'rxjs';

@WebSocketGateway({
  cors: { origin: '*' },
})
export class CommunityGateway implements OnGatewayConnection {
  @WebSocketServer()
  server: Server;
  private changes?: Subscription;

  afterInit(server: Server) {
    this.changes = this.usersService.settingsChanged.subscribe((id) => {
      server.to(`community:user:${id}`).emit('settings_changed');
    });
    this.changes.add(
      forumUnreadChanges.subscribe((id) => {
        if (id === null) return; // Public updates already go to the whole community.
        server.to(`community:user:${id}`).emit('community_changed', {});
      }),
    );
    this.changes.add(
      this.usersService.accountDeleted.subscribe(({ userId, deviceId }) => {
        const room = server.to(`community:user:${userId}`);
        (deviceId ? room.except(`device:${userId}:${deviceId}`) : room).emit(
          'account_deleted',
          { userId },
        );
      }),
    );
    this.changes.add(
      this.usersService.credentialsChanged.subscribe((id) => {
        server.in(`community:user:${id}`).disconnectSockets(true);
      }),
    );
    this.changes.add(
      this.usersService.journalChanged.subscribe((id) => {
        server
          .to(id === null ? 'community' : `community:user:${id}`)
          .emit('journal_changed');
      }),
    );
    this.changes.add(
      this.usersService.journalDevicesChanged.subscribe((id) => {
        server.to(`community:user:${id}`).emit('journal_devices_changed');
      }),
    );
    this.changes.add(
      this.usersService.deviceDisconnected.subscribe(({ userId, deviceId }) => {
        const room = server.in(`device:${userId}:${deviceId}`);
        room.emit('journal_device_disconnected', { userId, deviceId });
        room.emit('settings_changed');
        room.disconnectSockets(true);
      }),
    );
  }

  onModuleDestroy() {
    this.changes?.unsubscribe();
  }

  constructor(
    private readonly jwtService: JwtService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
  ) {}

  async handleConnection(client: AuthenticatedSocket) {
    const user = await authenticateSocket(
      client,
      this.jwtService,
      this.usersService,
    );
    if (!user) return;
    void client.join('community');
    await client.join(`community:user:${user.id}`);
    if (user.deviceId) await client.join(`device:${user.id}:${user.deviceId}`);
    client.emit('settings_changed');
    client.emit('journal_changed');
  }

  emitCommunityUnreadChanged() {
    forumUnreadChanges.next(null);
    this.server.to('community').emit('community_changed', {});
  }

  emitUserRestrictionChanged(userId: number) {
    this.server
      ?.to(`community:user:${userId}`)
      .emit('community_changed', { restrictionChanged: true });
  }
}
