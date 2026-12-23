import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  Index,
  CreateDateColumn,
  UpdateDateColumn,
  JoinColumn,
  Check,
} from 'typeorm';
import { User } from 'src/users/entities/user.entity';

export type RefreshTokenHistoryEntry = {
  hash: string;
  validUntil: number;
};

@Entity('user_sessions')
@Check('journal_session_pairing_kind', `"pairingKind" IN ('android','web')`)
@Index('journal_android_installation', ['userId', 'journalProofHash'], {
  unique: true,
  where: '"journalProofHash" IS NOT NULL',
})
@Index(['userId', 'deviceId'], { unique: true })
export class UserSession {
  @PrimaryGeneratedColumn()
  id: number;

  @ManyToOne(() => User, (user) => user.sessions)
  @JoinColumn({ name: 'userId' })
  user: User;

  @Column()
  userId: number;

  @Column({ length: 64 })
  deviceId: string;

  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  journalProofHash: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  journalLabel: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  pairingKind: 'android' | 'web' | null;

  @Column({ type: 'text' })
  refreshTokenHash: string;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  refreshTokenHistory: RefreshTokenHistoryEntry[];

  @Column({ type: 'text', nullable: true })
  devicePubKey: string | null;

  @Column({ type: 'varchar', length: 32, default: 'ed25519' })
  deviceKeyAlg: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  userAgent: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  @Column({ type: 'varchar', length: 12, nullable: true })
  deviceType: 'phone' | 'tablet' | 'web' | 'android' | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  deviceModel: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastOpenedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  lastUsedAt: Date;
}
