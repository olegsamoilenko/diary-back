import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddNavigationTabs1796515400000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" ADD "navigationTabs" jsonb',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" DROP COLUMN "navigationTabs"',
    );
  }
}
