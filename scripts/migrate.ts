import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { requireDatabaseUrl } from "./load-env";

// Arbitrary lock key so two migrators cannot apply files at the same time.
const MIGRATION_LOCK_KEY = 861234001;

async function main(): Promise<void> {
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-migrate",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const dir = path.join(process.cwd(), "db", "migrations");
    const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();

    for (const filename of files) {
      const existing = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [
        filename,
      ]);
      if (existing.rowCount) {
        console.log(`skip  ${filename}`);
        continue;
      }

      const sql = await readFile(path.join(dir, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
        await client.query("COMMIT");
        console.log(`apply ${filename}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
