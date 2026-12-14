import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

@Entity('journal_device_control')
@Check(
  'journal_device_control_generation_check',
  '"generation" BETWEEN 0 AND 4000000',
)
export class JournalDeviceControl {
  @Column({ type: 'jsonb', nullable: true })
  phrase: import('../journal-device-access').JournalPhrase | null;
  @Column({ type: 'integer', default: 0 })
  generation: number;

  @PrimaryColumn({
    name: 'user_id',
    type: 'integer',
    primaryKeyConstraintName: 'journal_device_control_pkey',
  })
  userId: number;

  @ManyToOne(() => User, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'journal_device_control_owner_fk',
  })
  user: User;

  @Column({ name: 'primary_device', length: 64 })
  primaryDevice: string;

  @Column({ name: 'primary_proof', type: 'char', length: 64 })
  primaryProof: string;

  @Index('journal_device_recovery_hash', { unique: true })
  @Column({ name: 'recovery_hash', type: 'char', length: 64, nullable: true })
  recoveryHash: string | null;

  @Column({ name: 'recovery_box', type: 'text', nullable: true })
  recoveryBox: string | null;

  @Column({
    name: 'recovery_used_by',
    type: 'char',
    length: 64,
    nullable: true,
  })
  recoveryUsedBy: string | null;
}
