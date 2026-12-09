import "server-only";
import { Pool, type PoolClient, type QueryResultRow } from "pg";

declare global {
  var __selectionPool: Pool | undefined;
}

export function getPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Copy .env.example to .env.local.");
  }
  if (!global.__selectionPool) {
    global.__selectionPool = new Pool({
      connectionString,
      max: 10,
      application_name: "selection-backoffice",
    });
  }
  return global.__selectionPool;
}

export async function query<T extends QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await client.query<T>(sql, params);
    return result.rows;
  } finally {
    client.release();
  }
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one to report.
    }
    throw error;
  } finally {
    client.release();
  }
}

export function safeDbError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not reach the database.";
  if (err.message.includes("DATABASE_URL")) return err.message;
  return "Could not reach the database. Check DATABASE_URL and that Postgres is running.";
}
