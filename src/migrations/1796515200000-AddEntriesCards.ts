import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEntriesCards1796515200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE "user_settings" ADD "entriesCards" jsonb');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" DROP COLUMN "entriesCards"',
    );
  }
}
