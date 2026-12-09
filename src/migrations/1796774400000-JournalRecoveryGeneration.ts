import { MigrationInterface, QueryRunner } from 'typeorm';

export class JournalRecoveryGeneration1796774400000
  implements MigrationInterface
{
  async up(runner: QueryRunner) {
    await runner.query(
      'ALTER TABLE journal_device_control ADD COLUMN IF NOT EXISTS generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 4000000)',
    );
  }
  async down(runner: QueryRunner) {
    // Dropping the mapping would silently reconnect accounts to an older journal.
    await runner.query(
      "DO $$ BEGIN IF EXISTS (SELECT 1 FROM journal_device_control WHERE generation <> 0) THEN RAISE EXCEPTION 'Active journal generations exist'; END IF; END $$",
    );
    await runner.query(
      'ALTER TABLE journal_device_control DROP COLUMN generation',
    );
  }
}
