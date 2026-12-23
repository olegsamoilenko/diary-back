import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { SubscriptionBasePlanId } from '../subscriptions/types';

@Entity('web_access_invites')
export class WebInvite {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ unique: true, select: false }) digest!: string;
  @Column() label!: string;
  @Column() createdBy!: number;
  @Column() days!: number;
  @Column() credits!: number;
  @Column({ type: 'varchar' }) tier!: SubscriptionBasePlanId;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @Column({ type: 'timestamptz' }) activateBy!: Date;
  @Column({ type: 'timestamptz', nullable: true }) activatedAt!: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) expiresAt!: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) revokedAt!: Date | null;
  @Column({ type: 'int', nullable: true, unique: true }) userId!: number | null;
  @Column({ type: 'varchar', nullable: true, unique: true, select: false })
  login!: string | null;
  @Column({ type: 'varchar', nullable: true, select: false }) verifier!:
    | string
    | null;
  @Column({ type: 'varchar', nullable: true, select: false }) envelope!:
    | string
    | null;
}
