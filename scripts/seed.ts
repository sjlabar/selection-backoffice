import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { EXAMPLE_STAFF, EXAMPLE_USER_PASSWORD } from "../src/lib/example-users";
import { hashPassword } from "../src/lib/password";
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
      const passwordHash = await hashPassword(EXAMPLE_USER_PASSWORD);
      for (const person of EXAMPLE_STAFF) {
        const primary = person.roles[0];
        const inserted = await client.query<{ id: string }>(
          `
          INSERT INTO users (
            email, username, phone, display_name, role_id, kind, is_active, can_sign_in,
            password_hash, must_change_password, password_changed_at, notes
          )
          SELECT NULL, $1, $2, $3, r.id, 'person', true, true, $4, false, now(),
                 'EXAMPLE: synthetic staff user'
          FROM roles AS r
          WHERE r.code = $5
          RETURNING id::text AS id
          `,
          [person.username, person.phone, person.displayName, passwordHash, primary],
        );
        const id = inserted.rows[0]?.id;
        if (!id) throw new Error(`Could not insert ${person.username}.`);
        for (const code of person.roles.slice(1)) {
          await client.query(
            `
            INSERT INTO user_roles (user_id, role_id)
            SELECT $1::bigint, id FROM roles WHERE code = $2
            ON CONFLICT DO NOTHING
            `,
            [id, code],
          );
        }
      }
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
      shipments: number;
      loadsheets: number;
      movements: number;
      settlements: number;
      expenses: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM products WHERE notes LIKE 'EXAMPLE:%') AS products,
        (SELECT count(*)::int FROM skus WHERE notes LIKE 'EXAMPLE:%') AS skus,
        (SELECT count(*)::int FROM sku_review_queue WHERE raw_text LIKE 'EXAMPLE:%') AS reviews,
        (SELECT count(*)::int FROM orders WHERE notes LIKE 'EXAMPLE:%') AS orders,
        (SELECT count(*)::int FROM customers WHERE notes LIKE 'EXAMPLE:%') AS customers,
        (
          SELECT count(*)::int
          FROM shipments AS s
          JOIN shipment_orders AS so ON so.shipment_id = s.id
          JOIN orders AS o ON o.id = so.order_id
          WHERE o.notes LIKE 'EXAMPLE:%'
        ) AS shipments,
        (SELECT count(*)::int FROM loadsheets WHERE loadsheet_no LIKE 'LS-EX-%') AS loadsheets,
        (
          SELECT count(*)::int
          FROM stock_movements AS m
          JOIN skus AS s ON s.id = m.sku_id
          WHERE s.notes LIKE 'EXAMPLE:%'
        ) AS movements,
        (SELECT count(*)::int FROM courier_settlements WHERE notes LIKE 'EXAMPLE:%') AS settlements,
        (SELECT count(*)::int FROM expenses WHERE coalesce(notes, '') LIKE 'EXAMPLE:%' OR coalesce(description, '') LIKE 'EXAMPLE:%') AS expenses
    `);
    const row = counts.rows[0];
    console.log(
      `example data ready: ${row?.products ?? 0} products, ${row?.skus ?? 0} SKUs, ${row?.reviews ?? 0} review rows, ${row?.orders ?? 0} orders, ${row?.customers ?? 0} customers, ${row?.shipments ?? 0} shipments, ${row?.loadsheets ?? 0} loadsheets, ${row?.movements ?? 0} stock movements, ${row?.settlements ?? 0} courier statements, ${row?.expenses ?? 0} expenses`,
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
