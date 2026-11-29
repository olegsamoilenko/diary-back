import { MigrationInterface, QueryRunner } from 'typeorm';

export class DefaultShortAiReflectionOff1795824000000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user_settings"
      ALTER COLUMN "shortAiReflectionEnabled" SET DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user_settings"
      ALTER COLUMN "shortAiReflectionEnabled" SET DEFAULT true`);
  }
}
