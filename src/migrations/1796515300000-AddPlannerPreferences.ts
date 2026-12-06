import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPlannerPreferences1796515300000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" ADD "plannerVisibility" jsonb, ADD "plannerAppearance" jsonb, ADD "plannerArchive" jsonb',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "user_settings" DROP COLUMN "plannerVisibility", DROP COLUMN "plannerAppearance", DROP COLUMN "plannerArchive"',
    );
  }
}
