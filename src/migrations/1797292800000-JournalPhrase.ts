import { MigrationInterface, QueryRunner } from 'typeorm';

export class JournalPhrase1797292800000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(
      'ALTER TABLE journal_device_control ADD COLUMN IF NOT EXISTS phrase jsonb',
    );
  }
  async down(q: QueryRunner) {
    await q.query(
      "DO $$ BEGIN IF EXISTS (SELECT 1 FROM journal_device_control WHERE phrase IS NOT NULL) THEN RAISE EXCEPTION 'Active phrase backups exist'; END IF; END $$",
    );
    await q.query('ALTER TABLE journal_device_control DROP COLUMN phrase');
  }
}
