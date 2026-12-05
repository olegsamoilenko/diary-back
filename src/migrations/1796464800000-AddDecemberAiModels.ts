import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDecemberAiModels1796464800000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const model of ['gpt-6.1-terra', 'gpt-6-luna', 'qwen4-max']) {
      await queryRunner.query(
        `ALTER TYPE "public"."token_usage_history_aimodel_enum" ADD VALUE IF NOT EXISTS '${model}'`,
      );
    }
  }

  async down(): Promise<void> {
    // Retain model IDs referenced by existing usage history after a rollback.
  }
}
