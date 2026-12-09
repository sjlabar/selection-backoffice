import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { normalizePkPhone } from "../src/lib/phone";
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
        "customers",
        "order_lines",
        "order_status_history",
        "orders",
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

  async function insertCustomer(phone = "03008880001"): Promise<string> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name) VALUES ($1, 'Test customer') RETURNING id::text`,
      [phone],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function insertOrder(args: {
    customerId: string;
    orderNo: string;
    status?: string;
    channel?: string;
    paymentMode?: string;
    sale?: string;
    advance?: string;
    externalRef?: string | null;
    withHistory?: boolean;
  }): Promise<string> {
    const status = args.status ?? "placed";
    const result = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, customer_id, order_date, status,
         payment_mode, sale_amount, advance_received, external_ref
       ) VALUES (
         $1, $2::order_channel, $3, DATE '2026-11-02', $4::order_status,
         $5::payment_mode, $6, $7, $8
       )
       RETURNING id::text`,
      [
        args.orderNo,
        args.channel ?? "manual",
        args.customerId,
        status,
        args.paymentMode ?? "cod",
        args.sale ?? "1000.00",
        args.advance ?? "0",
        args.externalRef ?? null,
      ],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    if (args.withHistory !== false) {
      await addStatus(id, null, status);
    }
    return id;
  }

  async function addStatus(orderId: string, fromStatus: string | null, toStatus: string): Promise<void> {
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, $2::order_status, $3::order_status, 'user')`,
      [orderId, fromStatus, toStatus],
    );
  }

  it("keeps the six order statuses and maps Booked, Pending, and Remitted", async () => {
    const channels = await client.query<{ enumlabel: string }>(`
      SELECT e.enumlabel
      FROM pg_enum AS e
      JOIN pg_type AS t ON t.oid = e.enumtypid
      WHERE t.typname = 'order_channel'
      ORDER BY e.enumsortorder
    `);
    assert.deepEqual(
      channels.rows.map((row) => row.enumlabel),
      ["shopify", "whatsapp", "instagram", "facebook", "reseller", "manual"],
    );

    const statuses = await client.query<{ enumlabel: string }>(`
      SELECT e.enumlabel
      FROM pg_enum AS e
      JOIN pg_type AS t ON t.oid = e.enumtypid
      WHERE t.typname = 'order_status'
      ORDER BY e.enumsortorder
    `);
    assert.deepEqual(
      statuses.rows.map((row) => row.enumlabel),
      ["placed", "confirmed", "dispatched", "delivered", "returned", "cancelled"],
    );

    const mapped = await client.query<{ raw: string; status: string | null }>(`
      SELECT raw, map_sheet_order_status(raw)::text AS status
      FROM (
        VALUES
          ('Booked'),
          (' pending '),
          ('Remitted'),
          ('Cancel Pending (tag)'),
          ('Returned (courier)'),
          ('In Transit'),
          ('Fulfilled'),
          ('Placed')
      ) AS v(raw)
    `);
    assert.deepEqual(mapped.rows, [
      { raw: "Booked", status: "confirmed" },
      { raw: " pending ", status: "confirmed" },
      { raw: "Remitted", status: "delivered" },
      { raw: "Cancel Pending (tag)", status: null },
      { raw: "Returned (courier)", status: null },
      { raw: "In Transit", status: "dispatched" },
      { raw: "Fulfilled", status: "dispatched" },
      { raw: "Placed", status: "placed" },
    ]);

    const payments = await client.query<{ raw: string; status: string | null }>(`
      SELECT raw, map_sheet_payment_status(raw)::text AS status
      FROM (VALUES ('Pending'), ('Paid'), ('Remitted'), ('Booked')) AS v(raw)
    `);
    assert.deepEqual(payments.rows, [
      { raw: "Pending", status: "pending" },
      { raw: "Paid", status: "paid" },
      { raw: "Remitted", status: "remitted" },
      { raw: "Booked", status: null },
    ]);

    await expectDbError(`SELECT 'booked'::order_status`, [], /invalid input value for enum order_status/);
    await expectDbError(`SELECT 'remitted'::order_status`, [], /invalid input value for enum order_status/);
    await expectDbError(`SELECT 'wholesale'::order_channel`, [], /invalid input value for enum order_channel/);
  });

  it("normalises Pakistani mobiles the same way as the app", async () => {
    const samples = [
      "0300-900-1001",
      "+92 300 9001001",
      "3009001001",
      "0212345678",
      "",
      "EXAMPLE",
      "00923009001001",
    ];
    for (const sample of samples) {
      const result = await client.query<{ phone: string | null }>(
        "SELECT normalize_pk_phone($1) AS phone",
        [sample],
      );
      assert.equal(result.rows[0]?.phone ?? null, normalizePkPhone(sample), sample);
    }

    const stored = await client.query<{ phone_norm: string }>(
      `INSERT INTO customers (phone_norm, name)
       VALUES (normalize_pk_phone('+92 300 8880002'), 'Normalised')
       RETURNING phone_norm`,
    );
    assert.equal(stored.rows[0]?.phone_norm, "03008880002");

    await expectDbError(
      `INSERT INTO customers (phone_norm, name) VALUES ('0300123', 'Short')`,
      [],
      /customers_phone_format/,
    );
    await expectDbError(
      `INSERT INTO customers (phone_norm, name) VALUES ('03008880002', 'Again')`,
      [],
      /customers_phone_norm_key/,
    );
  });

  it("computes COD and rejects bad amounts, phones, and duplicate refs", async () => {
    const customerId = await insertCustomer();
    const codOrder = await insertOrder({
      customerId,
      orderNo: "T-COD",
      sale: "1000.00",
      advance: "250.00",
    });
    const cod = await client.query<{ cod_amount: string; is_generated: string }>(`
      SELECT o.cod_amount::text, c.is_generated
      FROM orders AS o
      JOIN information_schema.columns AS c
        ON c.table_schema = 'public' AND c.table_name = 'orders' AND c.column_name = 'cod_amount'
      WHERE o.id = $1
    `, [codOrder]);
    assert.equal(cod.rows[0]?.cod_amount, "750.00");
    assert.equal(cod.rows[0]?.is_generated, "ALWAYS");

    await client.query(`UPDATE orders SET sale_amount = 500 WHERE id = $1`, [codOrder]);
    const reduced = await client.query<{ cod_amount: string }>(
      `SELECT cod_amount::text FROM orders WHERE id = $1`,
      [codOrder],
    );
    assert.equal(reduced.rows[0]?.cod_amount, "250.00");

    const prepaid = await insertOrder({
      customerId,
      orderNo: "T-PREPAID",
      paymentMode: "bank_prepaid",
      sale: "1000.00",
      advance: "400.00",
    });
    const prepaidCod = await client.query<{ cod_amount: string }>(
      `SELECT cod_amount::text FROM orders WHERE id = $1`,
      [prepaid],
    );
    assert.equal(prepaidCod.rows[0]?.cod_amount, "0.00");

    await expectDbError(
      `UPDATE orders SET cod_amount = 1 WHERE id = $1`,
      [codOrder],
      /cod_amount/,
    );
    await expectDbError(
      `UPDATE orders SET discount_amount = -1 WHERE id = $1`,
      [codOrder],
      /orders_amounts_nonneg/,
    );
    await expectDbError(
      `UPDATE orders SET advance_received = 1001 WHERE id = $1`,
      [codOrder],
      /orders_advance_within_sale/,
    );
    await expectDbError(
      `INSERT INTO orders (order_no, channel, customer_id, order_date)
       VALUES ('T-COD', 'manual', $1, DATE '2026-11-02')`,
      [customerId],
      /orders_order_no_key/,
    );

    await insertOrder({
      customerId,
      orderNo: "T-WA",
      channel: "whatsapp",
      externalRef: "msg-1",
    });
    await expectDbError(
      `INSERT INTO orders (order_no, channel, customer_id, order_date, external_ref)
       VALUES ('T-WA-2', 'whatsapp', $1, DATE '2026-11-03', 'msg-1')`,
      [customerId],
      /orders_external_ref_key/,
    );
    const otherChannel = await insertOrder({
      customerId,
      orderNo: "T-IG",
      channel: "instagram",
      externalRef: "msg-1",
    });
    assert.ok(otherChannel);

    await expectDbError(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1, 1, 0, 'x')`,
      [codOrder],
      /order_lines_qty_positive/,
    );
    await expectDbError(
      `INSERT INTO order_lines (order_id, line_no, qty) VALUES ($1, 1, 1)`,
      [codOrder],
      /order_lines_sku_known/,
    );
  });

  it("requires status history and only allows the confirmed steps", async () => {
    const customerId = await insertCustomer();
    const bare = await insertOrder({ customerId, orderNo: "T-BARE", withHistory: false });
    await expectDbError(
      `SET CONSTRAINTS orders_status_matches_history IMMEDIATE`,
      [],
      /has no status history/,
    );
    await addStatus(bare, null, "placed");

    await expectDbError(
      `UPDATE orders SET status = 'confirmed' WHERE id = $1`,
      [bare],
      /only through order_status_history/,
    );
    await client.query(`SELECT set_config('selection.order_status_write', '1', true)`);
    await client.query(`UPDATE orders SET status = 'confirmed' WHERE id = $1`, [bare]);
    await client.query(`SELECT set_config('selection.order_status_write', '', true)`);
    await expectDbError(
      `SET CONSTRAINTS orders_status_matches_history IMMEDIATE`,
      [],
      /does not match status history/,
    );

    const opening = await insertOrder({ customerId, orderNo: "T-OPEN", withHistory: false });
    await expectDbError(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, 'placed', 'confirmed', 'user')`,
      [opening],
      /null from_status/,
    );

    const moving = await insertOrder({ customerId, orderNo: "T-MOVE" });
    await expectDbError(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, NULL, 'confirmed', 'user')`,
      [moving],
      /does not match current status/,
    );
    await expectDbError(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, 'placed', 'dispatched', 'user')`,
      [moving],
      /cannot move from placed to dispatched/,
    );
    await addStatus(moving, "placed", "cancelled");
    const cancelled = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1`,
      [moving],
    );
    assert.equal(cancelled.rows[0]?.status, "cancelled");

    const dispatched = await insertOrder({
      customerId,
      orderNo: "T-DISPATCH",
      status: "dispatched",
    });
    await expectDbError(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, 'dispatched', 'cancelled', 'user')`,
      [dispatched],
      /cannot move from dispatched to cancelled/,
    );
    await addStatus(dispatched, "dispatched", "returned");
    const returned = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1`,
      [dispatched],
    );
    assert.equal(returned.rows[0]?.status, "returned");
  });

  it("keeps orders, lines, and status history from being rewritten", async () => {
    const customerId = await insertCustomer();
    const orderId = await insertOrder({ customerId, orderNo: "T-KEEP" });
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1, 1, 1, 'SEL-9001A')`,
      [orderId],
    );
    await expectDbError(`DELETE FROM orders WHERE id = $1`, [orderId], /orders are not deleted/);
    await expectDbError(`DELETE FROM order_lines WHERE order_id = $1`, [orderId], /order_lines are not deleted/);
    await expectDbError(
      `UPDATE order_status_history SET source_detail = 'no' WHERE order_id = $1`,
      [orderId],
      /append-only/,
    );
    await expectDbError(
      `DELETE FROM order_status_history WHERE order_id = $1`,
      [orderId],
      /append-only/,
    );
  });

  it("keeps a courier return as a flag and can mark pre-19 Aug orders", async () => {
    const customerId = await insertCustomer();
    const orderId = await insertOrder({
      customerId,
      orderNo: "T-RTO",
      status: "dispatched",
    });
    await client.query(
      `UPDATE orders
       SET courier_returned_at = timestamptz '2026-11-18 16:40:00+05', is_old_business = true
       WHERE id = $1`,
      [orderId],
    );
    const row = await client.query<{ status: string; flagged: boolean; old_business: boolean }>(
      `SELECT status::text, courier_returned_at IS NOT NULL AS flagged, is_old_business AS old_business
       FROM orders WHERE id = $1`,
      [orderId],
    );
    assert.deepEqual(row.rows[0], { status: "dispatched", flagged: true, old_business: true });
  });

  it("links unmatched live order lines to the SKU review queue", async () => {
    const normalised = await client.query<{ norm: string; plain: string }>(
      `SELECT normalize_sku_text($1) AS norm, upper(trim($1)) AS plain`,
      ["test sku 900."],
    );
    assert.equal(normalised.rows[0]?.norm, "TEST SKU 900");
    assert.notEqual(normalised.rows[0]?.norm, normalised.rows[0]?.plain);

    const customerId = await insertCustomer();
    const orderId = await insertOrder({ customerId, orderNo: "T-REVIEW" });
    await client.query(`INSERT INTO products (product_code, design_code) VALUES ('SEL-9020A', 'SEL-9020')`);
    await client.query(`
      INSERT INTO skus (product_id, sku_code)
      SELECT id, 'SEL-9020A' FROM products WHERE product_code = 'SEL-9020A'
    `);
    await client.query(
      `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
       VALUES ($1, normalize_sku_text($1), 'other', 'bad_format')`,
      ["test sku 900."],
    );
    const live = await client.query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw)
       VALUES ($1, 1, 1, 'test sku 900.')
       RETURNING id::text`,
      [orderId],
    );
    const removed = await client.query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw, removed_at)
       VALUES ($1, 2, 1, 'test sku 900.', now())
       RETURNING id::text`,
      [orderId],
    );
    const matched = await client.query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_id, sku_text_raw)
       SELECT $1, 3, 1, id, 'test sku 900.' FROM skus WHERE sku_code = 'SEL-9020A'
       RETURNING id::text`,
      [orderId],
    );
    const liveId = live.rows[0]?.id;
    const removedId = removed.rows[0]?.id;
    const matchedId = matched.rows[0]?.id;
    assert.ok(liveId && removedId && matchedId);

    const links = await client.query<{ order_line_id: string }>(
      `SELECT order_line_id::text FROM sku_review_order_lines WHERE order_id = $1 ORDER BY order_line_id`,
      [orderId],
    );
    assert.deepEqual(
      links.rows.map((row) => row.order_line_id),
      [liveId],
    );
  });
});
