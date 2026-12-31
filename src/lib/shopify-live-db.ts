import "server-only";
import { getPool } from "@/lib/db";
import type { Sql } from "@/lib/shopify-order";

export async function withShopifySql<T>(fn: (client: Sql) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    return await fn(client);
  } finally {
    client.release();
  }
}
