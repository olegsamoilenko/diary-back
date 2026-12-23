import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { Client } from 'pg';
import { postgresSsl } from '../common/postgres-ssl';
import { UsersService } from './users.service';

type Listener = EventEmitter & {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
};

@Injectable()
export class JournalNotificationsService
  implements OnModuleInit, OnModuleDestroy
{
  private current?: Listener;
  private retry?: NodeJS.Timeout;
  private closed = false;
  private delay = 1000;
  private readonly logger = new Logger(JournalNotificationsService.name);

  private readonly wakes = new Map<number, NodeJS.Timeout>();
  constructor(
    private readonly users: UsersService,
    private readonly push: PushNotificationsService,
  ) {}

  private queueWake(owner: number) {
    if (this.closed || this.wakes.has(owner)) return;
    this.wakes.set(
      owner,
      setTimeout(() => {
        this.wakes.delete(owner);
        void this.push
          .sendJournalWake(owner)
          .catch(() => this.logger.warn('Could not send journal wake'));
      }, 2500),
    );
  }

  onModuleInit() {
    void this.listen();
  }

  private async listen() {
    const client = new Client({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_DATABASE,
      ssl: postgresSsl(),
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    }) as Listener;
    this.current = client;
    const reconnect = () => {
      if (this.closed || this.current !== client) return;
      this.current = undefined;
      void client.end().catch(() => {});
      this.logger.warn(
        'Journal notification connection interrupted; reconnecting',
      );
      this.retry = setTimeout(() => void this.listen(), this.delay);
      this.delay = Math.min(this.delay * 2, 30000);
    };
    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on(
      'notification',
      (event: { channel: string; payload?: string }) => {
        if (
          this.current !== client ||
          event.channel !== 'nemory_journal_changed'
        )
          return;
        const owner = Number(event.payload);
        if (Number.isSafeInteger(owner) && owner > 0) {
          this.users.journalChanged.next(owner);
          this.queueWake(owner);
        }
      },
    );
    try {
      await client.connect();
      await client.query('LISTEN nemory_journal_changed');
      if (this.current !== client) return;
      this.delay = 1000;
      // Commits made while LISTEN was disconnected have no replayable signal.
      this.users.journalChanged.next(null);
    } catch {
      reconnect();
    }
  }

  async onModuleDestroy() {
    this.closed = true;
    clearTimeout(this.retry);
    for (const timer of this.wakes.values()) clearTimeout(timer);
    this.wakes.clear();
    const client = this.current;
    this.current = undefined;
    await client?.end().catch(() => {});
  }
}
