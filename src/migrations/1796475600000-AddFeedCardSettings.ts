import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFeedCardSettings1796475600000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" ADD COLUMN "todayCards" jsonb, ADD COLUMN "calendarCards" jsonb',
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" DROP COLUMN "todayCards", DROP COLUMN "calendarCards"',
    );
  }
}
