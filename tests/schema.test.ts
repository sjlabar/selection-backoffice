import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { normalizeSkuText } from "../src/lib/sku";

loadLocalEnv();
const url = process.env.DATABASE_URL;

describe("database schema", { skip: url ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: url, application_name: "selection-schema-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function expectDbError(sql: string, params: unknown[], pattern: RegExp): Promise<void> {
    await client.query("SAVEPOINT expect_error");
    let failed = false;
    try {
      await client.query(sql, params);
    } catch (error) {
      failed = true;
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT expect_error");
    }
    assert.equal(failed, true);
  }

  it("is Postgres 17 with the Phase 1 tables", async () => {
    const version = await client.query<{ version_num: number }>(
      "SELECT current_setting('server_version_num')::int AS version_num",
    );
    assert.ok((version.rows[0]?.version_num ?? 0) >= 170000);

    const tables = await client.query<{ table_name: string }>(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);
    assert.deepEqual(
      tables.rows.map((row) => row.table_name),
      [
        "app_settings",
        "audit_log",
        "permissions",
        "products",
        "role_permissions",
        "roles",
        "schema_migrations",
        "sku_aliases",
        "sku_cost_history",
        "sku_review_queue",
        "skus",
        "users",
      ],
    );
  });

  it("seeds the five placeholder roles and the two confirmed permissions", async () => {
    const roles = await client.query<{ code: string }>(
      "SELECT code FROM roles ORDER BY sort_order",
    );
    assert.deepEqual(
      roles.rows.map((row) => row.code),
      ["owner", "manager", "accountant", "warehouse", "order_team"],
    );

    const cost = await client.query<{ code: string }>(`
      SELECT r.code
      FROM roles AS r
      JOIN role_permissions AS rp ON rp.role_id = r.id
      WHERE rp.permission_code = 'view_cost_and_profit'
      ORDER BY r.code
    `);
    assert.deepEqual(
      cost.rows.map((row) => row.code),
      ["owner"],
    );

    const approvers = await client.query<{ code: string }>(`
      SELECT r.code
      FROM roles AS r
      JOIN role_permissions AS rp ON rp.role_id = r.id
      WHERE rp.permission_code = 'approve'
      ORDER BY r.code
    `);
    const setting = await client.query<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'expense_approver_roles'",
    );
    assert.deepEqual(
      approvers.rows.map((row) => row.code),
      (setting.rows[0]?.value ?? "").split(",").sort(),
    );

    await client.query(
      `INSERT INTO roles (code, name, description, sort_order) VALUES ('picker', 'Picker', 'Added without a migration', 60)`,
    );
    const added = await client.query("SELECT 1 FROM roles WHERE code = 'picker'");
    assert.equal(added.rowCount, 1);
  });

  it("stores currency, timezone, and the Shopify push switch", async () => {
    const rows = await client.query<{ key: string; value: string }>(`
      SELECT key, value FROM app_settings
      WHERE key IN ('currency_code', 'business_timezone', 'shopify_inventory_sync_enabled', 'delivered_not_paid_late_days', 'party_default_terms_days')
      ORDER BY key
    `);
    assert.deepEqual(rows.rows, [
      { key: "business_timezone", value: "Asia/Karachi" },
      { key: "currency_code", value: "PKR" },
      { key: "delivered_not_paid_late_days", value: "10" },
      { key: "party_default_terms_days", value: "15" },
      { key: "shopify_inventory_sync_enabled", value: "false" },
    ]);
  });

  it("normalises SKU text the same way as the app", async () => {
    const samples = [
      "  'sel-9001a  ",
      "sel - 9001a.",
      "sel  9001   a",
      "EXAMPLE: SKU missing",
      "SEL-9002B-2",
      "\tS10-67B-1\n",
    ];
    for (const sample of samples) {
      const result = await client.query<{ norm: string }>(
        "SELECT normalize_sku_text($1) AS norm",
        [sample],
      );
      assert.equal(result.rows[0]?.norm, normalizeSkuText(sample), sample);
    }
  });

  it("accepts a SEL- SKU and rejects a new S## code, a mismatched code, and a size on unstitched", async () => {
    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, design_code, name)
       VALUES ('SEL-9010A', 'SEL-9010', 'test')
       RETURNING id`,
    );
    const productId = product.rows[0]?.id;
    assert.ok(productId);

    await client.query(
      `INSERT INTO skus (product_id, sku_code, colour_no) VALUES ($1, 'SEL-9010A', NULL)`,
      [productId],
    );

    await expectDbError(
      `INSERT INTO products (product_code, is_legacy_code) VALUES ('S10-9010A', false)`,
      [],
      /products_new_code_sel_prefix/,
    );
    await expectDbError(
      `INSERT INTO products (product_code, is_legacy_code) VALUES ('SEL-9012A', true)`,
      [],
      /products_new_code_sel_prefix/,
    );
    await expectDbError(
      `INSERT INTO skus (product_id, sku_code, colour_no) VALUES ($1, 'SEL-9010A-1', NULL)`,
      [productId],
      /does not match product/,
    );
    await expectDbError(
      `INSERT INTO skus (product_id, sku_code, colour_no, size_code) VALUES ($1, 'SEL-9010A', NULL, 'M')`,
      [productId],
      /unstitched SKU/,
    );
    await expectDbError(
      `INSERT INTO skus (product_id, sku_code, colour_no) VALUES ($1, 'SEL-9010A', NULL)`,
      [productId],
      /skus_product_colour_size_key|duplicate key/,
    );
  });

  it("keeps a no-number SKU and a numbered colour as a review flag, not a hard block", async () => {
    await client.query(
      `INSERT INTO products (product_code, design_code) VALUES ('SEL-9011C', 'SEL-9011')`,
    );
    await client.query(`
      INSERT INTO skus (product_id, sku_code, colour_no)
      SELECT id, 'SEL-9011C', NULL FROM products WHERE product_code = 'SEL-9011C'
      UNION ALL
      SELECT id, 'SEL-9011C-3', 3 FROM products WHERE product_code = 'SEL-9011C'
    `);
    const mixed = await client.query<{ product_code: string }>(
      "SELECT product_code FROM sku_mixed_colour_numbering WHERE product_code = 'SEL-9011C'",
    );
    assert.deepEqual(mixed.rows, [{ product_code: "SEL-9011C" }]);
  });

  it("appends cost history and blocks edits", async () => {
    await client.query(
      `INSERT INTO products (product_code) VALUES ('SEL-9013A')`,
    );
    await client.query(`
      INSERT INTO skus (product_id, sku_code)
      SELECT id, 'SEL-9013A' FROM products WHERE product_code = 'SEL-9013A'
    `);
    await client.query(`
      INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source)
      SELECT id, 10.50, DATE '2026-08-19', 'manual' FROM skus WHERE sku_code = 'SEL-9013A'
    `);
    const current = await client.query<{ unit_cost: string }>(`
      SELECT unit_cost::text FROM sku_current_cost
      WHERE sku_id = (SELECT id FROM skus WHERE sku_code = 'SEL-9013A')
    `);
    assert.equal(current.rows[0]?.unit_cost, "10.50");

    await expectDbError(
      `UPDATE sku_cost_history SET unit_cost = 11 WHERE sku_id = (SELECT id FROM skus WHERE sku_code = 'SEL-9013A')`,
      [],
      /append-only/,
    );
    await expectDbError(
      `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from)
       SELECT id, -1, DATE '2026-08-20' FROM skus WHERE sku_code = 'SEL-9013A'`,
      [],
      /sku_cost_history_nonneg/,
    );
  });

  it("refuses an alias that is already a SKU code, and refuses audit updates", async () => {
    await client.query(`INSERT INTO products (product_code) VALUES ('SEL-9014A')`);
    await client.query(`
      INSERT INTO skus (product_id, sku_code)
      SELECT id, 'SEL-9014A' FROM products WHERE product_code = 'SEL-9014A'
    `);
    await expectDbError(
      `INSERT INTO sku_aliases (sku_id, alias_text, alias_norm)
       SELECT id, 'SEL-9014A', 'SEL-9014A' FROM skus WHERE sku_code = 'SEL-9014A'`,
      [],
      /canonical sku_code/,
    );

    await client.query(
      `INSERT INTO audit_log (table_name, row_id, action, new_values) VALUES ('products', 1, 'insert', '{}')`,
    );
    await expectDbError(`UPDATE audit_log SET reason = 'no' WHERE table_name = 'products'`, [], /append-only/);
    await expectDbError(`DELETE FROM audit_log WHERE table_name = 'products'`, [], /append-only/);
  });
});
