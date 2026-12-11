import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

@Entity('moment_creation_stats')
@Unique('UQ_moment_creation_user_moment', ['userId', 'momentId'])
@Index('IDX_moment_creation_date', ['createdAt'])
export class MomentCreationStat {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_moment_creation_user',
  })
  user: User | null;

  @Column({ name: 'moment_id', type: 'uuid' })
  momentId: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
