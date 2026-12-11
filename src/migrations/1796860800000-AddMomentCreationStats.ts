import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMomentCreationStats1796860800000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE IF NOT EXISTS "moment_creation_stats" (
        "id" SERIAL PRIMARY KEY,
        "user_id" integer,
        "moment_id" uuid NOT NULL,
        "created_at" timestamptz NOT NULL,
        CONSTRAINT "UQ_moment_creation_user_moment" UNIQUE ("user_id", "moment_id"),
        CONSTRAINT "FK_moment_creation_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL
      )
    `);
    await runner.query(
      'CREATE INDEX IF NOT EXISTS "IDX_moment_creation_date" ON "moment_creation_stats" ("created_at")',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "moment_creation_stats"');
  }
}
