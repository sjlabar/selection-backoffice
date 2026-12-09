import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-seed",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const sql = await readFile(path.join(process.cwd(), "db", "seed.sql"), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    const counts = await client.query<{
      products: number;
      skus: number;
      reviews: number;
      orders: number;
      customers: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM products WHERE notes LIKE 'EXAMPLE:%') AS products,
        (SELECT count(*)::int FROM skus WHERE notes LIKE 'EXAMPLE:%') AS skus,
        (SELECT count(*)::int FROM sku_review_queue WHERE raw_text LIKE 'EXAMPLE:%') AS reviews,
        (SELECT count(*)::int FROM orders WHERE notes LIKE 'EXAMPLE:%') AS orders,
        (SELECT count(*)::int FROM customers WHERE notes LIKE 'EXAMPLE:%') AS customers
    `);
    const row = counts.rows[0];
    console.log(
      `example data ready: ${row?.products ?? 0} products, ${row?.skus ?? 0} SKUs, ${row?.reviews ?? 0} review rows, ${row?.orders ?? 0} orders, ${row?.customers ?? 0} customers`,
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
