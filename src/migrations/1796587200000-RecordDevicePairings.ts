import { MigrationInterface, QueryRunner } from 'typeorm';

export class RecordDevicePairings1796587200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "user_sessions"
      ADD COLUMN IF NOT EXISTS "journalProofHash" varchar(64),
      ADD COLUMN IF NOT EXISTS "journalLabel" varchar(80),
      ADD COLUMN IF NOT EXISTS "pairingKind" varchar(8)
        CONSTRAINT journal_session_pairing_kind CHECK ("pairingKind" IN ('android','web'))`);
    await runner.query(`CREATE UNIQUE INDEX IF NOT EXISTS journal_android_installation
      ON user_sessions ("userId", "journalProofHash") WHERE "journalProofHash" IS NOT NULL`);
    await runner.query(`CREATE TABLE IF NOT EXISTS journal_device_control (
      user_id integer PRIMARY KEY CONSTRAINT journal_device_control_owner_fk REFERENCES users(id) ON DELETE CASCADE,
      primary_device varchar(64) NOT NULL, primary_proof char(64) NOT NULL,
      recovery_hash char(64), recovery_box text, recovery_used_by char(64)
    )`);
    await runner.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS journal_device_recovery_hash ON journal_device_control(recovery_hash)',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE journal_device_control');
    await runner.query(`ALTER TABLE "user_sessions"
      DROP COLUMN "pairingKind", DROP COLUMN "journalLabel", DROP COLUMN "journalProofHash"`);
  }
}
