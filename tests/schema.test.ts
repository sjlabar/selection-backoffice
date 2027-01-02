import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { normalizeCn } from "../src/lib/cn";
import { normalizeSettlementCn } from "../src/lib/settlement-sheet";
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
    await client.query("SET CONSTRAINTS ALL DEFERRED");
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
        "bank_receipts",
        "courier_accounts",
        "courier_api_calls",
        "courier_settlements",
        "courier_status_map",
        "courier_status_reviews",
        "courier_tracking_apply_reviews",
        "courier_tracking_sync_accounts",
        "courier_tracking_sync_runs",
        "couriers",
        "customers",
        "exchange_return_lines",
        "expense_attachments",
        "expense_categories",
        "expense_category_aliases",
        "expenses",
        "fabric_purchases",
        "import_review_items",
        "import_row_links",
        "import_runs",
        "loadsheets",
        "login_attempts",
        "lot_charges",
        "lot_fabric_issues",
        "lot_packing_batches",
        "lot_packing_lines",
        "lot_stages",
        "meta_ad_spend_daily",
        "money_accounts",
        "order_lines",
        "order_status_history",
        "order_submit_keys",
        "orders",
        "parties",
        "party_bill_lines",
        "party_bill_payments",
        "party_bills",
        "permissions",
        "production_lots",
        "products",
        "recurring_expense_templates",
        "return_batches",
        "return_not_found_queue",
        "return_receipt_lines",
        "return_receipts",
        "return_scans",
        "role_permissions",
        "roles",
        "schema_migrations",
        "sessions",
        "settlement_adjustments",
        "settlement_bank_links",
        "settlement_import_files",
        "settlement_lines",
        "settlement_unmatched_queue",
        "settlement_upload_previews",
        "shipment_cn_review",
        "shipment_orders",
        "shipment_tracking_events",
        "shipments",
        "shopify_cancel_reviews",
        "shopify_inventory_sync",
        "shopify_product_sync_runs",
        "shopify_sync_order_errors",
        "shopify_sync_runs",
        "shopify_variant_reviews",
        "shopify_webhook_events",
        "sku_aliases",
        "sku_cost_history",
        "sku_review_queue",
        "skus",
        "stock_count_lines",
        "stock_count_sessions",
        "stock_locations",
        "stock_movements",
        "stock_opening_review",
        "supplier_payments",
        "user_roles",
        "users",
      ],
    );
  });

  it("seeds the five placeholder roles and the confirmed permissions", async () => {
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

    const cutover = await client.query<{ code: string }>(`
      SELECT r.code
      FROM roles AS r
      JOIN role_permissions AS rp ON rp.role_id = r.id
      WHERE rp.permission_code = 'view_cutover'
      ORDER BY r.code
    `);
    assert.deepEqual(
      cutover.rows.map((row) => row.code),
      ["manager", "owner"],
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

  it("normalises a settlement CN the same way as the app", async () => {
    const samples = ["  '564152690000061.0 ", "mx7590000002", "17304590000009", "  ", ".0"];
    for (const sample of samples) {
      const result = await client.query<{ norm: string | null }>(
        "SELECT normalize_settlement_cn($1) AS norm",
        [sample],
      );
      assert.equal(result.rows[0]?.norm ?? null, normalizeSettlementCn(sample), sample);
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
          ('Cancel Pending'),
          ('Cancelled (Merged)'),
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
      { raw: "Cancel Pending", status: null },
      { raw: "Cancelled (Merged)", status: "cancelled" },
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
      "+9203009001001",
      "+923009001001",
      "+15550001111",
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
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1, 1, -1, 'x')`,
      [codOrder],
      /order_lines_qty_nonneg/,
    );
    const zeroQty = await client.query(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1, 99, 0, 'EXAMPLE: zero qty') RETURNING qty`,
      [codOrder],
    );
    assert.equal(zeroQty.rows[0]?.qty, 0);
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

  async function actorId(): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function courierId(code: string): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text FROM couriers WHERE code = $1`,
      [code],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function bookParcel(args: {
    orderId: string;
    method?: "courier" | "hand_delivered";
    courier?: string | null;
    cn?: string | null;
    pending?: boolean;
    note?: string | null;
  }): Promise<string> {
    const actor = await actorId();
    const courier = args.courier ? await courierId(args.courier) : null;
    const result = await client.query<{ id: string }>(
      `
      SELECT book_shipment(
        ARRAY[$1::bigint],
        $2::delivery_method,
        $3::bigint,
        NULL,
        $4,
        $5,
        $6,
        $7::bigint
      )::text AS id
      `,
      [
        args.orderId,
        args.method ?? "courier",
        courier,
        args.cn ?? null,
        args.pending ?? false,
        args.note ?? null,
        actor,
      ],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("seeds the six active couriers and keeps duplicate CNs on a review list", async () => {
    const couriers = await client.query<{ code: string; is_active: boolean }>(
      `SELECT code, is_active FROM couriers ORDER BY code`,
    );
    assert.deepEqual(couriers.rows, [
      { code: "leopards", is_active: true },
      { code: "mnp", is_active: true },
      { code: "postex", is_active: true },
      { code: "sonic", is_active: true },
      { code: "tcs", is_active: true },
      { code: "trax", is_active: true },
    ]);
    const other = await client.query(
      `SELECT 1 FROM couriers WHERE code = 'other' OR lower(name) = 'other'`,
    );
    assert.equal(other.rowCount, 0);

    const actor = await client.query(
      `SELECT 1 FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    assert.equal(actor.rowCount, 1);

    const accounts = await client.query<{ account_no: string }>(`
      SELECT a.account_no
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE c.code = 'leopards'
      ORDER BY a.account_no
    `);
    assert.deepEqual(
      accounts.rows.map((row) => row.account_no),
      ["203628", "7001", "MX01"],
    );
    const leopardTypes = await client.query<{ account_no: string; account_type: string }>(`
      SELECT a.account_no, a.account_type::text AS account_type
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE c.code = 'leopards'
      ORDER BY a.account_no
    `);
    assert.deepEqual(leopardTypes.rows, [
      { account_no: "203628", account_type: "cod" },
      { account_no: "7001", account_type: "non_cod" },
      { account_no: "MX01", account_type: "cod" },
    ]);
    const trax = await client.query<{ account_no: string; account_type: string }>(`
      SELECT a.account_no, a.account_type::text AS account_type
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE c.code = 'trax'
    `);
    assert.deepEqual(trax.rows, [{ account_no: "002272", account_type: "cod" }]);
    const alias = await client.query<{ sonic: string; trax: string; same: boolean }>(`
      SELECT sonic.code AS sonic, trax.code AS trax,
             canonical_courier_id(sonic.id) = trax.id AS same
      FROM couriers AS sonic
      JOIN couriers AS trax ON trax.id = sonic.alias_of_id
      WHERE sonic.code = 'sonic'
    `);
    assert.deepEqual(alias.rows, [{ sonic: "sonic", trax: "trax", same: true }]);
    const sonicAccounts = await client.query(
      `SELECT 1 FROM courier_accounts AS a JOIN couriers AS c ON c.id = a.courier_id WHERE c.code = 'sonic'`,
    );
    assert.equal(sonicAccounts.rowCount, 0);
    const switches = await client.query<{ api_enabled: boolean; booking_api_enabled: boolean }>(`
      SELECT a.api_enabled, a.booking_api_enabled
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE c.code = 'trax' AND a.account_no = '002272'
    `);
    assert.deepEqual(switches.rows, [{ api_enabled: false, booking_api_enabled: false }]);

    const samples = ["  mx7590000099 ", "'564152699000001", "  ", ""];
    for (const sample of samples) {
      const result = await client.query<{ cn: string | null }>(
        `SELECT normalize_cn($1) AS cn`,
        [sample],
      );
      assert.equal(result.rows[0]?.cn ?? null, normalizeCn(sample), sample);
    }
  });

  it("requires a CN for COD, and lets a prepaid order stay pending without dispatching", async () => {
    const customerId = await insertCustomer("03008880011");
    const cod = await insertOrder({ customerId, orderNo: "T-COD-CN", status: "confirmed" });
    await expectDbError(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', id, NULL, NULL, true, NULL, $2::bigint)
       FROM couriers WHERE code = 'mnp'`,
      [cod, await actorId()],
      /CN baad mein is only for prepaid orders/,
    );
    await expectDbError(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', id, NULL, NULL, false, NULL, $2::bigint)
       FROM couriers WHERE code = 'mnp'`,
      [cod, await actorId()],
      /a COD order needs a CN/,
    );

    const codCn = "564152699000011";
    const shipmentId = await bookParcel({ orderId: cod, courier: "mnp", cn: codCn });
    const stillConfirmed = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1`,
      [cod],
    );
    assert.equal(stillConfirmed.rows[0]?.status, "confirmed");

    const oddCn = await bookParcel({
      orderId: await insertOrder({
        customerId,
        orderNo: "T-ODD-CN",
        status: "confirmed",
      }),
      courier: "mnp",
      cn: "12345",
    });
    assert.ok(oddCn);

    const prepaid = await insertOrder({
      customerId,
      orderNo: "T-PRE-CN",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    const pendingId = await bookParcel({
      orderId: prepaid,
      courier: "tcs",
      pending: true,
    });
    const pending = await client.query<{ status: string; cn_pending: boolean; cn: string | null }>(
      `
      SELECT o.status::text, s.cn_pending, s.cn
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE s.id = $1
      `,
      [pendingId],
    );
    assert.deepEqual(pending.rows[0], { status: "confirmed", cn_pending: true, cn: null });

    await expectDbError(
      `UPDATE orders SET payment_mode = 'cod' WHERE id = $1`,
      [prepaid],
      /CN baad mein is only for prepaid orders/,
    );

    const listed = await client.query<{ shipment_id: string }>(
      `SELECT shipment_id::text FROM shipments_cn_pending WHERE shipment_id = $1`,
      [pendingId],
    );
    assert.equal(listed.rows[0]?.shipment_id, pendingId);
    const waiting = await client.query(
      `SELECT 1 FROM shipments_booked_not_picked_up WHERE shipment_id = $1`,
      [shipmentId],
    );
    assert.equal(waiting.rowCount, 1);

    await client.query(`UPDATE couriers SET is_active = false WHERE code = 'sonic'`);
    await expectDbError(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', id, NULL, 'SONIC1', false, NULL, $2::bigint)
       FROM couriers WHERE code = 'sonic'`,
      [
        await insertOrder({ customerId, orderNo: "T-SONIC", status: "confirmed", paymentMode: "bank_prepaid" }),
        await actorId(),
      ],
      /this courier cannot be picked/,
    );
  });

  it("rejects a duplicate CN per courier and lets import flag it instead", async () => {
    const customerId = await insertCustomer("03008880012");
    const first = await insertOrder({ customerId, orderNo: "T-DUP-1", status: "confirmed" });
    const second = await insertOrder({ customerId, orderNo: "T-DUP-2", status: "confirmed" });
    const cn = "564152699000022";
    await bookParcel({ orderId: first, courier: "mnp", cn });
    await expectDbError(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', id, NULL, $2, false, NULL, $3::bigint)
       FROM couriers WHERE code = 'mnp'`,
      [second, cn, await actorId()],
      /shipments_courier_cn_key/,
    );

    const otherCourier = await insertOrder({
      customerId,
      orderNo: "T-DUP-3",
      status: "confirmed",
    });
    const reused = await bookParcel({ orderId: otherCourier, courier: "leopards", cn });
    assert.ok(reused);

    const reviewA = await client.query<{ id: string }>(
      `SELECT flag_cn_for_review('mnp', $1, 'T-DUP-2', 'duplicate_cn', 'EXAMPLE: sheet row')::text AS id`,
      [cn],
    );
    const reviewB = await client.query(
      `SELECT flag_cn_for_review('mnp', $1, 'T-DUP-2b', 'duplicate_cn', 'EXAMPLE: sheet row again')`,
      [cn],
    );
    assert.ok(reviewA.rows[0]?.id);
    assert.equal(reviewB.rowCount, 1);
    const stored = await client.query<{ shipments: number; reviews: number }>(
      `
      SELECT
        (SELECT count(*)::int FROM shipments WHERE cn = normalize_cn($1) AND courier_id = (SELECT id FROM couriers WHERE code = 'mnp')) AS shipments,
        (SELECT count(*)::int FROM shipment_cn_review WHERE cn = normalize_cn($1) AND reason = 'duplicate_cn') AS reviews
      `,
      [cn],
    );
    assert.deepEqual(stored.rows[0], { shipments: 1, reviews: 2 });

    const flagged = await client.query<{ id: string }>(
      `SELECT flag_cn_for_review('other', '564152699000077', '#9948', 'duplicate_cn', NULL)::text AS id`,
    );
    const unknown = await client.query<{ reason: string; courier_id: string | null }>(
      `SELECT reason, courier_id::text FROM shipment_cn_review WHERE id = $1::bigint`,
      [flagged.rows[0]?.id],
    );
    assert.deepEqual(unknown.rows[0], { reason: "unknown_courier", courier_id: null });
  });

  it("requires a hand-delivery note and dispatches only when that parcel is handed over", async () => {
    const customerId = await insertCustomer("03008880013");
    const orderId = await insertOrder({
      customerId,
      orderNo: "T-HAND",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    await expectDbError(
      `SELECT book_shipment(ARRAY[$1::bigint], 'hand_delivered', NULL, NULL, NULL, false, '  ', $2::bigint)`,
      [orderId, await actorId()],
      /hand delivery needs a note/,
    );
    const shipmentId = await bookParcel({
      orderId,
      method: "hand_delivered",
      note: "Hassan from the shop",
    });
    const booked = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1`,
      [orderId],
    );
    assert.equal(booked.rows[0]?.status, "confirmed");

    await expectDbError(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1, 'confirmed', 'dispatched', 'user')`,
      [orderId],
      /an order becomes Dispatched only at handover/,
    );
    await expectDbError(
      `UPDATE shipments SET status = 'picked_up' WHERE id = $1`,
      [shipmentId],
      /shipments.status changes only through handover/,
    );

    const sheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet(id, NULL, $1::bigint)::text AS id FROM couriers WHERE code = 'mnp'`,
      [await actorId()],
    );
    await expectDbError(
      `SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`,
      [sheet.rows[0]?.id, shipmentId, await actorId()],
      /a hand delivery is not put on a courier loadsheet/,
    );

    await client.query(`SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint)`, [
      shipmentId,
      await actorId(),
    ]);
    const dispatched = await client.query<{ status: string; source: string }>(
      `
      SELECT o.status::text, h.change_source AS source
      FROM orders AS o
      JOIN order_status_history AS h ON h.order_id = o.id AND h.to_status = 'dispatched'
      WHERE o.id = $1
      `,
      [orderId],
    );
    assert.deepEqual(dispatched.rows[0], { status: "dispatched", source: "courier" });
  });

  it("dispatches a loadsheet at handover and keeps courier returned as a flag", async () => {
    const customerId = await insertCustomer("03008880014");
    const cod = await insertOrder({ customerId, orderNo: "T-HO-COD", status: "confirmed" });
    const prepaid = await insertOrder({
      customerId,
      orderNo: "T-HO-PRE",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    const codShipment = await bookParcel({
      orderId: cod,
      courier: "mnp",
      cn: "564152699000033",
    });
    const pendingShipment = await bookParcel({
      orderId: prepaid,
      courier: "tcs",
      pending: true,
    });
    const actor = await actorId();
    const mnp = await courierId("mnp");
    const tcs = await courierId("tcs");

    const codSheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet($1::bigint, NULL, $2::bigint)::text AS id`,
      [mnp, actor],
    );
    const codSheetId = codSheet.rows[0]?.id;
    assert.ok(codSheetId);
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      codSheetId,
      codShipment,
      actor,
    ]);
    await expectDbError(
      `UPDATE loadsheets SET status = 'handed_over', pickup_at = now(), handed_over_to = 'rider' WHERE id = $1`,
      [codSheetId],
      /handed over only through hand_over_loadsheet/,
    );
    await client.query(
      `SELECT hand_over_loadsheet($1::bigint, 'M&P rider', timestamptz '2026-12-01 15:00:00+05', $2::bigint)`,
      [codSheetId, actor],
    );
    const codStatus = await client.query<{ status: string; detail: string }>(
      `
      SELECT o.status::text, h.source_detail AS detail
      FROM orders AS o
      JOIN order_status_history AS h ON h.order_id = o.id AND h.to_status = 'dispatched'
      WHERE o.id = $1
      `,
      [cod],
    );
    assert.equal(codStatus.rows[0]?.status, "dispatched");
    assert.match(codStatus.rows[0]?.detail ?? "", /handed over/);

    const before = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1`,
      [cod],
    );
    await client.query(
      `SELECT mark_courier_returned($1::bigint, timestamptz '2026-12-05 11:00:00+05', $2::bigint)`,
      [codShipment, actor],
    );
    const returned = await client.query<{
      status: string;
      flagged: boolean;
      shipment: string;
      n: number;
    }>(
      `
      SELECT
        o.status::text,
        o.courier_returned_at IS NOT NULL AS flagged,
        s.status::text AS shipment,
        (SELECT count(*)::int FROM order_status_history WHERE order_id = o.id) AS n
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE o.id = $1
      `,
      [cod],
    );
    assert.equal(returned.rows[0]?.status, "dispatched");
    assert.equal(returned.rows[0]?.flagged, true);
    assert.equal(returned.rows[0]?.shipment, "returned");
    assert.equal(returned.rows[0]?.n, before.rows[0]?.n);

    const tcsSheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet($1::bigint, NULL, $2::bigint)::text AS id`,
      [tcs, actor],
    );
    const tcsSheetId = tcsSheet.rows[0]?.id;
    assert.ok(tcsSheetId);
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      tcsSheetId,
      pendingShipment,
      actor,
    ]);
    await client.query(`SELECT hand_over_loadsheet($1::bigint, 'TCS rider', NULL, $2::bigint)`, [
      tcsSheetId,
      actor,
    ]);
    const prepaidRow = await client.query<{ status: string; cn_pending: boolean; cn: string | null }>(
      `
      SELECT o.status::text, s.cn_pending, s.cn
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE o.id = $1
      `,
      [prepaid],
    );
    assert.deepEqual(prepaidRow.rows[0], { status: "dispatched", cn_pending: true, cn: null });

    await client.query(`SELECT add_shipment_cn($1::bigint, '  123456789012 ', $2::bigint)`, [
      pendingShipment,
      actor,
    ]);
    const added = await client.query<{ cn: string; cn_pending: boolean; added: boolean; status: string }>(
      `
      SELECT s.cn, s.cn_pending, s.cn_added_at IS NOT NULL AS added, o.status::text AS status
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE s.id = $1
      `,
      [pendingShipment],
    );
    assert.deepEqual(added.rows[0], {
      cn: "123456789012",
      cn_pending: false,
      added: true,
      status: "dispatched",
    });

    await expectDbError(`DELETE FROM shipments WHERE id = $1`, [codShipment], /shipments rows are not deleted/);
  });

  async function userIdByEmail(email: string): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text FROM users WHERE email = $1`,
      [email],
    );
    const id = result.rows[0]?.id;
    assert.ok(id, email);
    return id;
  }

  async function locationId(code: string): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text FROM stock_locations WHERE code = $1`,
      [code],
    );
    const id = result.rows[0]?.id;
    assert.ok(id, code);
    return id;
  }

  async function insertSku(productCode: string): Promise<string> {
    await client.query(`INSERT INTO products (product_code) VALUES ($1)`, [productCode]);
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code)
       SELECT id, $1 FROM products WHERE product_code = $1
       RETURNING id::text`,
      [productCode],
    );
    const id = sku.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function onHand(skuId: string, code: string): Promise<number> {
    const result = await client.query<{ qty: number }>(
      `
      SELECT coalesce(h.qty_on_hand, 0)::int AS qty
      FROM stock_locations AS l
      LEFT JOIN stock_on_hand_by_location AS h
        ON h.location_id = l.id AND h.sku_id = $1::bigint
      WHERE l.code = $2
      `,
      [skuId, code],
    );
    return result.rows[0]?.qty ?? 0;
  }

  async function addLine(orderId: string, skuId: string, qty = 1, lineNo = 1): Promise<string> {
    const result = await client.query<{ id: string }>(
      `
      INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price)
      VALUES ($1::bigint, $2, $3::bigint, $4, 1000)
      RETURNING id::text
      `,
      [orderId, lineNo, skuId, qty],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("seeds locations and keeps only the warehouse sellable", async () => {
    const rows = await client.query<{ code: string; location_type: string; is_sellable: boolean }>(`
      SELECT code, location_type::text, is_sellable
      FROM stock_locations
      ORDER BY code
    `);
    assert.deepEqual(
      rows.rows.map((row) => row.code),
      ["AK-PRINT", "ATT-PRINT", "AW-PRINT", "CUT", "DHOBI", "DMG", "EMB", "WH"],
    );
    const sellable = rows.rows.filter((row) => row.is_sellable).map((row) => row.code);
    assert.deepEqual(sellable, ["WH"]);
    const byCode = new Map(rows.rows.map((row) => [row.code, row.location_type]));
    assert.equal(byCode.get("AK-PRINT"), "printing_factory");
    assert.equal(byCode.get("AW-PRINT"), "printing_factory");
    assert.equal(byCode.get("DHOBI"), "dhobi");
    assert.equal(byCode.get("DMG"), "damaged");
    assert.equal(byCode.get("CUT"), "cutting");
  });

  it("posts stock only through movements and ignores a pending adjustment", async () => {
    const skuId = await insertSku("SEL-9101A");
    const wh = await locationId("WH");
    const actor = await actorId();
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 4, 'opening:test:9101', 'EXAMPLE: open', timestamptz '2026-11-01 09:00:00+05', $3::bigint)`,
      [skuId, wh, actor],
    );
    const again = await client.query<{ id: string }>(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 4, 'opening:test:9101', 'EXAMPLE: open', timestamptz '2026-11-01 09:00:00+05', $3::bigint)::text AS id`,
      [skuId, wh, actor],
    );
    const count = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE sku_id = $1::bigint AND movement_type = 'opening_balance'`,
      [skuId],
    );
    assert.equal(count.rows[0]?.n, 1);
    assert.ok(again.rows[0]?.id);

    await expectDbError(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 0, 'opening:test:zero', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, actor],
      /positive count/,
    );
    await expectDbError(
      `SELECT post_stock_movement($1::bigint, $2::bigint, 'purchase', -1, 'purchase_doc', 'purchase:bad', p_actor => $3::bigint)`,
      [skuId, wh, actor],
      /stock_movements_sign/,
    );

    const purchase = await client.query<{ id: string }>(
      `SELECT post_stock_movement($1::bigint, $2::bigint, 'purchase', 2, 'purchase_doc', 'purchase:9101:1', p_actor => $3::bigint)::text AS id`,
      [skuId, wh, actor],
    );
    const same = await client.query<{ id: string }>(
      `SELECT post_stock_movement($1::bigint, $2::bigint, 'purchase', 2, 'purchase_doc', 'purchase:9101:1', p_actor => $3::bigint)::text AS id`,
      [skuId, wh, actor],
    );
    assert.equal(same.rows[0]?.id, purchase.rows[0]?.id);
    await expectDbError(
      `SELECT post_stock_movement($1::bigint, $2::bigint, 'purchase', 3, 'purchase_doc', 'purchase:9101:1', p_actor => $3::bigint)`,
      [skuId, wh, actor],
      /already posted with a different quantity/,
    );

    const pending = await client.query<{ id: string }>(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, -9, 'short count', $3::bigint)::text AS id`,
      [skuId, wh, actor],
    );
    assert.equal(await onHand(skuId, "WH"), 6);
    const current = await client.query<{ sellable: number; demand: number }>(
      `SELECT qty_sellable::int AS sellable, qty_open_demand::int AS demand FROM stock_current WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.deepEqual(current.rows[0], { sellable: 6, demand: 0 });

    await expectDbError(
      `UPDATE stock_movements SET qty = 1 WHERE id = $1::bigint`,
      [pending.rows[0]?.id],
      /append-only/,
    );
    await expectDbError(
      `DELETE FROM stock_movements WHERE id = $1::bigint`,
      [purchase.rows[0]?.id],
      /append-only/,
    );

    const reversal = await client.query<{ id: string }>(
      `SELECT post_stock_reversal($1::bigint, $2::bigint, 'undo the purchase')::text AS id`,
      [purchase.rows[0]?.id, actor],
    );
    const reversalAgain = await client.query<{ id: string }>(
      `SELECT post_stock_reversal($1::bigint, $2::bigint, 'undo the purchase')::text AS id`,
      [purchase.rows[0]?.id, actor],
    );
    assert.equal(reversalAgain.rows[0]?.id, reversal.rows[0]?.id);
    assert.equal(await onHand(skuId, "WH"), 4);
  });

  it("blocks outgoing stock below zero unless a manager or the owner overrides", async () => {
    const skuId = await insertSku("SEL-9102A");
    const wh = await locationId("WH");
    const dmg = await locationId("DMG");
    const warehouse = await actorId();
    const manager = await userIdByEmail("manager.placeholder@selection.pk");
    const owner = await userIdByEmail("owner.placeholder@selection.pk");
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 1, 'opening:test:9102', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, warehouse],
    );

    await expectDbError(
      `SELECT post_stock_transfer($1::bigint, $2::bigint, $3::bigint, 2, $4::bigint)`,
      [skuId, wh, dmg, warehouse],
      /stock would go below 0/,
    );
    assert.equal(await onHand(skuId, "WH"), 1);

    await expectDbError(
      `SELECT post_stock_transfer($1::bigint, $2::bigint, $3::bigint, 2, $4::bigint, p_negative_override => true, p_approved_by => $4::bigint, p_reason => 'warehouse tried')`,
      [skuId, wh, dmg, warehouse],
      /only a manager or the owner can override/,
    );

    const transfer = await client.query<{ id: string }>(
      `
      SELECT post_stock_transfer(
        $1::bigint, $2::bigint, $3::bigint, 2, $4::bigint,
        p_negative_override => true,
        p_approved_by => $5::bigint,
        p_reason => 'counted late'
      )::text AS id
      `,
      [skuId, wh, dmg, warehouse, manager],
    );
    assert.ok(transfer.rows[0]?.id);
    assert.equal(await onHand(skuId, "WH"), -1);
    assert.equal(await onHand(skuId, "DMG"), 2);
    const audit = await client.query<{ reason: string; action: string }>(
      `
      SELECT reason, action
      FROM audit_log
      WHERE table_name = 'stock_movements'
        AND reason = 'counted late'
        AND changed_by = $1::bigint
      `,
      [manager],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0]?.action, "insert");

    const pair = await client.query<{ n: number; total: number; skus: number; locs: number }>(
      `
      SELECT
        count(*)::int AS n,
        coalesce(sum(qty), 0)::int AS total,
        count(DISTINCT sku_id)::int AS skus,
        count(DISTINCT location_id)::int AS locs
      FROM stock_movements
      WHERE transfer_id = $1::uuid
      `,
      [transfer.rows[0]?.id],
    );
    assert.deepEqual(pair.rows[0], { n: 2, total: 0, skus: 1, locs: 2 });

    const own = await client.query<{ id: string }>(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, 1, 'my own count', $3::bigint)::text AS id`,
      [skuId, wh, manager],
    );
    await expectDbError(
      `SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, false)`,
      [own.rows[0]?.id, manager],
      /different person/,
    );
    await client.query(`SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, false)`, [
      own.rows[0]?.id,
      owner,
    ]);
    const decided = await client.query<{ status: string }>(
      `SELECT approval_status::text AS status FROM stock_movements WHERE id = $1::bigint`,
      [own.rows[0]?.id],
    );
    assert.equal(decided.rows[0]?.status, "approved");
  });

  it("requires approval before an adjustment changes stock", async () => {
    const skuId = await insertSku("SEL-9103A");
    const wh = await locationId("WH");
    const warehouse = await actorId();
    const manager = await userIdByEmail("manager.placeholder@selection.pk");
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 3, 'opening:test:9103', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, warehouse],
    );
    const adjustment = await client.query<{ id: string }>(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, -1, 'one short', $3::bigint)::text AS id`,
      [skuId, wh, warehouse],
    );
    assert.equal(await onHand(skuId, "WH"), 3);
    await expectDbError(
      `SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, false)`,
      [adjustment.rows[0]?.id, warehouse],
      /only a manager or the owner can approve/,
    );
    assert.equal(await onHand(skuId, "WH"), 3);

    await client.query(`SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, false)`, [
      adjustment.rows[0]?.id,
      manager,
    ]);
    assert.equal(await onHand(skuId, "WH"), 2);
    const queued = await client.query(
      `SELECT 1 FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(queued.rowCount, 0);

    const rejected = await client.query<{ id: string }>(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, 5, 'not this', $3::bigint)::text AS id`,
      [skuId, wh, warehouse],
    );
    await client.query(`SELECT decide_stock_adjustment($1::bigint, 'rejected', $2::bigint, false)`, [
      rejected.rows[0]?.id,
      manager,
    ]);
    assert.equal(await onHand(skuId, "WH"), 2);

    const tooFar = await client.query<{ id: string }>(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, -9, 'below zero', $3::bigint)::text AS id`,
      [skuId, wh, warehouse],
    );
    await expectDbError(
      `SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, false)`,
      [tooFar.rows[0]?.id, manager],
      /stock would go below 0/,
    );
    await client.query(`SELECT decide_stock_adjustment($1::bigint, 'approved', $2::bigint, true)`, [
      tooFar.rows[0]?.id,
      manager,
    ]);
    assert.equal(await onHand(skuId, "WH"), -7);
    const overrideAudit = await client.query(
      `
      SELECT 1 FROM audit_log
      WHERE table_name = 'stock_movements'
        AND row_id = $1::bigint
        AND action = 'update'
        AND changed_by = $2::bigint
      `,
      [tooFar.rows[0]?.id, manager],
    );
    assert.equal(overrideAudit.rowCount, 1);
  });

  it("posts sale_dispatch from handover once, and skips a line with no SKU", async () => {
    const skuId = await insertSku("SEL-9104A");
    const wh = await locationId("WH");
    const actor = await actorId();
    const manager = await userIdByEmail("manager.placeholder@selection.pk");
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 1, 'opening:test:9104', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, actor],
    );

    const customerId = await insertCustomer("03008880021");
    const orderId = await insertOrder({
      customerId,
      orderNo: "T-STK-1",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    const lineId = await addLine(orderId, skuId, 2);
    const shipmentId = await bookParcel({ orderId, courier: "tcs", pending: true });
    const sheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet(id, NULL, $1::bigint)::text AS id FROM couriers WHERE code = 'tcs'`,
      [actor],
    );
    const sheetId = sheet.rows[0]?.id;
    assert.ok(sheetId);
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      sheetId,
      shipmentId,
      actor,
    ]);
    await expectDbError(
      `SELECT hand_over_loadsheet($1::bigint, 'TCS rider', NULL, $2::bigint)`,
      [sheetId, actor],
      /stock would go below 0/,
    );
    const still = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1::bigint`,
      [orderId],
    );
    assert.equal(still.rows[0]?.status, "confirmed");
    assert.equal(await onHand(skuId, "WH"), 1);
    const sheetStatus = await client.query<{ status: string }>(
      `SELECT status::text FROM loadsheets WHERE id = $1::bigint`,
      [sheetId],
    );
    assert.equal(sheetStatus.rows[0]?.status, "open");

    await client.query(
      `SELECT hand_over_loadsheet($1::bigint, 'TCS rider', NULL, $2::bigint, true, 'late entry', $3::bigint)`,
      [sheetId, actor, manager],
    );
    assert.equal(await onHand(skuId, "WH"), -1);
    const movement = await client.query<{ n: number; key: string; qty: number }>(
      `
      SELECT count(*)::int AS n, min(source_key) AS key, min(qty) AS qty
      FROM stock_movements
      WHERE order_line_id = $1::bigint
      `,
      [lineId],
    );
    assert.equal(movement.rows[0]?.n, 1);
    assert.equal(movement.rows[0]?.key, `order_line:${lineId}:dispatch`);
    assert.equal(movement.rows[0]?.qty, -2);
    await client.query(
      `SELECT post_dispatch_stock(ARRAY[$1::bigint], now(), $2::bigint)`,
      [shipmentId, actor],
    );
    const stillOne = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE order_line_id = $1::bigint`,
      [lineId],
    );
    assert.equal(stillOne.rows[0]?.n, 1);

    const unmatchedCustomer = await insertCustomer("03008880022");
    const unmatched = await insertOrder({
      customerId: unmatchedCustomer,
      orderNo: "T-STK-UNMATCHED",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_text_raw, qty, unit_price)
       VALUES ($1::bigint, 1, 'EXAMPLE: unknown sku', 1, 1000)`,
      [unmatched],
    );
    const hand = await bookParcel({
      orderId: unmatched,
      method: "hand_delivered",
      note: "given at the shop",
    });
    await client.query(`SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint)`, [hand, actor]);
    const unmatchedMoves = await client.query<{ n: number }>(
      `
      SELECT count(*)::int AS n
      FROM stock_movements AS m
      JOIN order_lines AS ol ON ol.id = m.order_line_id
      WHERE ol.order_id = $1::bigint
      `,
      [unmatched],
    );
    assert.equal(unmatchedMoves.rows[0]?.n, 0);
    const dispatched = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1::bigint`,
      [unmatched],
    );
    assert.equal(dispatched.rows[0]?.status, "dispatched");

    await client.query(
      `SELECT mark_courier_returned($1::bigint, now(), $2::bigint)`,
      [shipmentId, actor],
    );
    const returns = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE sku_id = $1::bigint AND movement_type = 'return_receipt'`,
      [skuId],
    );
    assert.equal(returns.rows[0]?.n, 0);
    assert.equal(await onHand(skuId, "WH"), -1);
  });

  it("leaves return, purchase, and production types ready without calling Shopify", async () => {
    const skuId = await insertSku("SEL-9105A");
    const wh = await locationId("WH");
    const dmg = await locationId("DMG");
    const actor = await actorId();
    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'production_lot_receipt', 3, 'production_lot',
        'lot:test:b1:' || $1::text, p_actor => $3::bigint
      )
      `,
      [skuId, wh, actor],
    );
    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'return_receipt', 1, 'return_receipt',
        'return_line:1:sellable', p_source_ref => 'ready for step 5', p_actor => $3::bigint
      )
      `,
      [skuId, wh, actor],
    );
    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'return_receipt', 1, 'return_receipt',
        'return_line:1:damaged', p_actor => $3::bigint
      )
      `,
      [skuId, dmg, actor],
    );
    assert.equal(await onHand(skuId, "WH"), 4);
    assert.equal(await onHand(skuId, "DMG"), 1);
    await expectDbError(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'return_receipt', -1, 'return_receipt', 'return_line:bad',
        p_actor => $3::bigint
      )
      `,
      [skuId, wh, actor],
      /stock_movements_sign/,
    );

    const none = await client.query(
      `SELECT 1 FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(none.rowCount, 0);
    const secrets = await client.query(
      `
      SELECT key FROM app_settings
      WHERE key ~* 'token|secret|password|api_key|credential'
      `,
    );
    assert.equal(secrets.rowCount, 0);

    await client.query(
      `UPDATE skus SET shopify_inventory_item_id = 9105001 WHERE id = $1::bigint`,
      [skuId],
    );
    await expectDbError(
      `UPDATE app_settings SET value = 'true' WHERE key = 'shopify_inventory_sync_enabled'`,
      [],
      /opening-stock review/,
    );
    await client.query(
      `
      UPDATE stock_opening_review
      SET status = 'ignored', resolved_at = now(), resolved_by = $1::bigint
      WHERE status = 'open'
      `,
      [actor],
    );
    await client.query(
      `UPDATE app_settings SET value = 'true' WHERE key = 'shopify_inventory_sync_enabled'`,
    );
    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'purchase', 1, 'purchase_doc', 'purchase:9105:sync',
        p_actor => $3::bigint
      )
      `,
      [skuId, wh, actor],
    );
    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'purchase', 1, 'purchase_doc', 'purchase:9105:sync-2',
        p_actor => $3::bigint
      )
      `,
      [skuId, wh, actor],
    );
    const queued = await client.query<{ n: number; status: string; qty: number | null }>(
      `
      SELECT count(*)::int AS n, min(status::text) AS status, min(qty_sent) AS qty
      FROM shopify_inventory_sync
      WHERE sku_id = $1::bigint AND status IN ('pending', 'sending')
      `,
      [skuId],
    );
    assert.equal(queued.rows[0]?.n, 1);
    assert.equal(queued.rows[0]?.status, "pending");
    assert.equal(queued.rows[0]?.qty, null);

    await client.query(
      `
      SELECT post_stock_movement(
        $1::bigint, $2::bigint, 'purchase', 1, 'purchase_doc', 'purchase:9105:dmg',
        p_actor => $3::bigint
      )
      `,
      [skuId, dmg, actor],
    );
    const stillOne = await client.query<{ n: number }>(
      `
      SELECT count(*)::int AS n
      FROM shopify_inventory_sync
      WHERE sku_id = $1::bigint AND status IN ('pending', 'sending')
      `,
      [skuId],
    );
    assert.equal(stillOne.rows[0]?.n, 1);
    const sent = await client.query(
      `SELECT 1 FROM shopify_inventory_sync WHERE sku_id = $1::bigint AND status = 'sent'`,
      [skuId],
    );
    assert.equal(sent.rowCount, 0);
  });

  it("does not block a dispatch that stays at zero on hand when open demand already uses the stock", async () => {
    const skuId = await insertSku("SEL-9106A");
    const wh = await locationId("WH");
    const actor = await actorId();
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 2, 'opening:test:9106', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, actor],
    );
    const customerId = await insertCustomer("03008880023");
    const waiting = await insertOrder({
      customerId,
      orderNo: "T-STK-DEMAND",
      status: "confirmed",
    });
    await addLine(waiting, skuId, 2);
    const available = await client.query<{ sellable: number; demand: number; available: number }>(
      `
      SELECT qty_sellable::int AS sellable, qty_open_demand::int AS demand, qty_available::int AS available
      FROM stock_current WHERE sku_id = $1::bigint
      `,
      [skuId],
    );
    assert.deepEqual(available.rows[0], { sellable: 2, demand: 2, available: 0 });

    const leaving = await insertOrder({
      customerId,
      orderNo: "T-STK-LEAVE",
      status: "confirmed",
      paymentMode: "bank_prepaid",
    });
    await addLine(leaving, skuId, 2);
    const shipmentId = await bookParcel({ orderId: leaving, courier: "tcs", pending: true });
    const sheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet(id, NULL, $1::bigint)::text AS id FROM couriers WHERE code = 'tcs'`,
      [actor],
    );
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      sheet.rows[0]?.id,
      shipmentId,
      actor,
    ]);
    await client.query(`SELECT hand_over_loadsheet($1::bigint, 'TCS rider', NULL, $2::bigint)`, [
      sheet.rows[0]?.id,
      actor,
    ]);
    assert.equal(await onHand(skuId, "WH"), 0);
  });

  it("rejects a transfer that is not a balanced pair", async () => {
    const skuId = await insertSku("SEL-9107A");
    const wh = await locationId("WH");
    const actor = await actorId();
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 5, 'opening:test:9107', 'EXAMPLE', now(), $3::bigint)`,
      [skuId, wh, actor],
    );
    await client.query(
      `
      INSERT INTO stock_movements (
        sku_id, location_id, movement_type, qty, source_type, source_key, transfer_id, occurred_at
      )
      VALUES (
        $1::bigint, $2::bigint, 'transfer', 1, 'transfer', 'transfer:lonely:in',
        '00000000-0000-4000-8000-000000009107'::uuid, now()
      )
      `,
      [skuId, wh],
    );
    await expectDbError(
      `SET CONSTRAINTS stock_movements_transfer_balanced IMMEDIATE`,
      [],
      /transfer needs two rows/,
    );
  });

  async function dispatchReturnParcel(args: {
    phone: string;
    orderNo: string;
    skuCode?: string;
    cn: string;
    qty?: number;
    opening?: number;
    courier?: string;
    skuText?: string;
  }): Promise<{ orderId: string; shipmentId: string; lineId: string; skuId: string | null }> {
    const qty = args.qty ?? 1;
    const actor = await actorId();
    let skuId: string | null = null;
    if (args.skuCode) {
      skuId = await insertSku(args.skuCode);
      await client.query(
        `SELECT post_opening_balance($1::bigint, $2::bigint, $3, $4, 'EXAMPLE', now(), $5::bigint)`,
        [skuId, await locationId("WH"), args.opening ?? qty, `opening:test:${args.skuCode}`, actor],
      );
    }
    const customerId = await insertCustomer(args.phone);
    const orderId = await insertOrder({ customerId, orderNo: args.orderNo, status: "confirmed" });
    let lineId: string;
    if (skuId) {
      lineId = await addLine(orderId, skuId, qty);
    } else {
      const line = await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, sku_text_raw, qty, unit_price)
         VALUES ($1::bigint, 1, $2, $3, 1000) RETURNING id::text`,
        [orderId, args.skuText ?? "EXAMPLE: unknown sku", qty],
      );
      lineId = line.rows[0]?.id ?? "";
      assert.ok(lineId);
    }
    const shipmentId = await bookParcel({
      orderId,
      courier: args.courier ?? "mnp",
      cn: args.cn,
    });
    const sheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet(id, NULL, $1::bigint)::text AS id FROM couriers WHERE code = $2`,
      [actor, args.courier ?? "mnp"],
    );
    const sheetId = sheet.rows[0]?.id;
    assert.ok(sheetId);
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      sheetId,
      shipmentId,
      actor,
    ]);
    await client.query(`SELECT hand_over_loadsheet($1::bigint, 'example rider', NULL, $2::bigint)`, [
      sheetId,
      actor,
    ]);
    return { orderId, shipmentId, lineId, skuId };
  }

  async function openReturnBatch(): Promise<string> {
    const batch = await client.query<{ id: string }>(
      `SELECT open_return_batch($1::bigint)::text AS id`,
      [await actorId()],
    );
    const id = batch.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("lists the seeded courier return that the warehouse has not received", async () => {
    const pending = await client.query<{ cn: string }>(
      `SELECT cn FROM returns_courier_returned_not_received WHERE cn = '564152690000002'`,
    );
    assert.equal(pending.rows[0]?.cn, "564152690000002");
    const queued = await client.query<{ cn: string }>(
      `SELECT cn_norm AS cn FROM returns_not_found_open WHERE cn_norm = 'MX7590000999'`,
    );
    assert.equal(queued.rows[0]?.cn, "MX7590000999");
    const stock = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE movement_type = 'return_receipt'`,
    );
    assert.equal(stock.rows[0]?.n, 0);
  });

  it("normalises a return CN, queues an unknown CN once, and still finds a short booked CN", async () => {
    const norm = await client.query<{ cn: string }>(
      `SELECT normalize_return_cn('  mx7591000001.0 ') AS cn`,
    );
    assert.equal(norm.rows[0]?.cn, "MX7591000001");

    const actor = await actorId();
    const batchId = await openReturnBatch();
    const invalid = await client.query<{ result: string; queue_id: string | null }>(
      `SELECT result::text, queue_id::text FROM record_return_scan($1::bigint, '646', $2::bigint, NULL)`,
      [batchId, actor],
    );
    assert.equal(invalid.rows[0]?.result, "invalid_format");
    assert.equal(invalid.rows[0]?.queue_id, null);

    const missing = "MX7591000099";
    await client.query(`SELECT record_return_scan($1::bigint, $2, $3::bigint, NULL)`, [
      batchId,
      missing,
      actor,
    ]);
    await client.query(`SELECT record_return_scan($1::bigint, $2, $3::bigint, NULL)`, [
      batchId,
      ` ${missing.toLowerCase()}.0 `,
      actor,
    ]);
    const openRows = await client.query<{ n: number; scans: number }>(
      `
      SELECT
        (SELECT count(*)::int FROM return_not_found_queue WHERE cn_norm = $1 AND status = 'open') AS n,
        (SELECT count(*)::int FROM return_scans WHERE cn_norm = $1 AND result = 'not_found') AS scans
      `,
      [missing],
    );
    assert.equal(openRows.rows[0]?.n, 1);
    assert.equal(openRows.rows[0]?.scans, 2);

    const customerId = await insertCustomer("03008880041");
    const shared = "564152691000077";
    await bookParcel({
      orderId: await insertOrder({ customerId, orderNo: "T-RET-PICK-A", status: "confirmed" }),
      courier: "mnp",
      cn: shared,
    });
    await bookParcel({
      orderId: await insertOrder({
        customerId,
        orderNo: "T-RET-PICK-B",
        status: "confirmed",
        paymentMode: "bank_prepaid",
      }),
      courier: "tcs",
      cn: shared,
    });
    const choose = await client.query<{ scan_id: string | null; match_count: number }>(
      `SELECT scan_id::text, match_count FROM record_return_scan($1::bigint, $2, $3::bigint, NULL)`,
      [batchId, shared, actor],
    );
    assert.equal(choose.rows[0]?.scan_id, null);
    assert.equal(choose.rows[0]?.match_count, 2);
    const picked = await client.query<{ result: string }>(
      `SELECT result::text FROM record_return_scan($1::bigint, $2, $3::bigint, $4::bigint)`,
      [batchId, shared, actor, await courierId("mnp")],
    );
    assert.equal(picked.rows[0]?.result, "matched");

    const shortShip = await bookParcel({
      orderId: await insertOrder({ customerId, orderNo: "T-RET-SHORT", status: "confirmed" }),
      courier: "mnp",
      cn: "1234567",
    });
    const shortScan = await client.query<{ result: string; shipment_id: string }>(
      `SELECT result::text, shipment_id::text FROM record_return_scan($1::bigint, '1234567', $2::bigint, NULL)`,
      [batchId, actor],
    );
    assert.equal(shortScan.rows[0]?.result, "matched");
    assert.equal(shortScan.rows[0]?.shipment_id, shortShip);

    const scanId = await client.query<{ id: string }>(
      `SELECT id::text FROM return_scans WHERE cn_norm = '646' AND result = 'invalid_format'`,
    );
    await expectDbError(
      `DELETE FROM return_scans WHERE id = $1::bigint`,
      [scanId.rows[0]?.id],
      /append-only/,
    );
    await expectDbError(
      `UPDATE return_scans SET raw_scan = 'no' WHERE cn_norm = '646'`,
      [],
      /append-only/,
    );
  });

  it("posts sellable and damaged stock once and sets Returned only through history", async () => {
    const actor = await actorId();
    const parcel = await dispatchReturnParcel({
      phone: "03008880051",
      orderNo: "T-RET-1",
      skuCode: "SEL-9108A",
      cn: "564152691000051",
      qty: 2,
      opening: 4,
    });
    assert.equal(await onHand(parcel.skuId ?? "", "WH"), 2);

    await client.query(`SELECT mark_courier_returned($1::bigint, timestamptz '2026-12-05 11:00:00+05', $2::bigint)`, [
      parcel.shipmentId,
      actor,
    ]);
    const before = await client.query<{ status: string; flagged: boolean }>(
      `SELECT status::text, courier_returned_at IS NOT NULL AS flagged FROM orders WHERE id = $1::bigint`,
      [parcel.orderId],
    );
    assert.deepEqual(before.rows[0], { status: "dispatched", flagged: true });
    const flaggedStock = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE sku_id = $1::bigint AND movement_type = 'return_receipt'`,
      [parcel.skuId],
    );
    assert.equal(flaggedStock.rows[0]?.n, 0);
    const listed = await client.query(
      `SELECT 1 FROM returns_courier_returned_not_received WHERE shipment_id = $1::bigint`,
      [parcel.shipmentId],
    );
    assert.equal(listed.rowCount, 1);

    const batchId = await openReturnBatch();
    const lines = JSON.stringify([
      { order_line_id: Number(parcel.lineId), qty_sellable: 1, qty_damaged: 1, qty_missing: 0 },
    ]);
    const saved = await client.query<{ id: string }>(
      `
      SELECT receive_return_receipt(
        $1::bigint, NULL::bigint, $2::bigint, '564152691000051.0',
        'courier_rto'::return_kind, 'refused'::return_reason,
        NULL, NULL::bigint, $3::jsonb, $4::bigint
      )::text AS id
      `,
      [parcel.shipmentId, batchId, lines, actor],
    );
    const receiptId = saved.rows[0]?.id;
    assert.ok(receiptId);
    assert.equal(await onHand(parcel.skuId ?? "", "WH"), 3);
    assert.equal(await onHand(parcel.skuId ?? "", "DMG"), 1);

    const after = await client.query<{ status: string; flagged: boolean }>(
      `SELECT status::text, courier_returned_at IS NOT NULL AS flagged FROM orders WHERE id = $1::bigint`,
      [parcel.orderId],
    );
    assert.deepEqual(after.rows[0], { status: "returned", flagged: true });
    const history = await client.query<{ from_status: string; to_status: string; change_source: string }>(
      `
      SELECT from_status::text, to_status::text, change_source
      FROM order_status_history
      WHERE order_id = $1::bigint
      ORDER BY id DESC
      LIMIT 1
      `,
      [parcel.orderId],
    );
    assert.deepEqual(history.rows[0], {
      from_status: "dispatched",
      to_status: "returned",
      change_source: "returns_scan",
    });
    const gone = await client.query(
      `SELECT 1 FROM returns_courier_returned_not_received WHERE shipment_id = $1::bigint`,
      [parcel.shipmentId],
    );
    assert.equal(gone.rowCount, 0);

    const line = await client.query<{ id: string }>(
      `SELECT id::text FROM return_receipt_lines WHERE receipt_id = $1::bigint`,
      [receiptId],
    );
    const lineId = line.rows[0]?.id;
    assert.ok(lineId);
    const movements = await client.query<{ code: string; qty: number; source_key: string }>(
      `
      SELECT l.code, m.qty, m.source_key
      FROM stock_movements AS m
      JOIN stock_locations AS l ON l.id = m.location_id
      WHERE m.return_receipt_id = $1::bigint
      ORDER BY m.source_key
      `,
      [receiptId],
    );
    assert.deepEqual(movements.rows, [
      { code: "DMG", qty: 1, source_key: `return_line:${lineId}:damaged` },
      { code: "WH", qty: 1, source_key: `return_line:${lineId}:sellable` },
    ]);
    const sync = await client.query(
      `SELECT 1 FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [parcel.skuId],
    );
    assert.equal(sync.rowCount, 0);

    const again = await client.query<{ result: string }>(
      `SELECT result::text FROM record_return_scan($1::bigint, '564152691000051', $2::bigint, NULL)`,
      [batchId, actor],
    );
    assert.equal(again.rows[0]?.result, "duplicate");
    assert.equal(await onHand(parcel.skuId ?? "", "WH"), 3);
    assert.equal(await onHand(parcel.skuId ?? "", "DMG"), 1);
    await expectDbError(
      `
      SELECT receive_return_receipt(
        $1::bigint, NULL::bigint, $2::bigint, '564152691000051',
        'courier_rto'::return_kind, 'unknown'::return_reason,
        NULL, NULL::bigint, $3::jsonb, $4::bigint
      )
      `,
      [parcel.shipmentId, batchId, lines, actor],
      /already received/,
    );
    await expectDbError(
      `INSERT INTO return_receipts (receipt_no, shipment_id) VALUES ('RR-TEST-DUP', $1::bigint)`,
      [parcel.shipmentId],
      /return_receipts_one_live_per_shipment/,
    );
    await expectDbError(
      `
      INSERT INTO return_receipt_lines (
        receipt_id, order_line_id, sku_id, qty_expected, qty_sellable, qty_damaged, qty_missing
      ) VALUES ($1::bigint, $2::bigint, $3::bigint, 1, 1, 1, 0)
      `,
      [receiptId, parcel.lineId, parcel.skuId],
      /return_receipt_lines_balance/,
    );
    await expectDbError(
      `INSERT INTO stock_movements (
         sku_id, location_id, movement_type, qty, source_type, source_key, occurred_at
       ) VALUES (
         $1::bigint, $2::bigint, 'return_receipt', 1, 'return_receipt', $3, now()
       )`,
      [parcel.skuId, await locationId("WH"), `return_line:${lineId}:sellable`],
      /stock_movements_source_key/,
    );
    await expectDbError(
      `UPDATE orders SET status = 'dispatched' WHERE id = $1::bigint`,
      [parcel.orderId],
      /order_status_history/,
    );
    await expectDbError(
      `DELETE FROM return_receipts WHERE id = $1::bigint`,
      [receiptId],
      /not deleted/,
    );
  });

  it("keeps a delivered order unless the customer sent every piece back, and skips an unknown SKU", async () => {
    const actor = await actorId();
    const partial = await dispatchReturnParcel({
      phone: "03008880052",
      orderNo: "T-RET-PART",
      skuCode: "SEL-9109A",
      cn: "564152691000052",
      qty: 2,
      opening: 4,
    });
    await addStatus(partial.orderId, "dispatched", "delivered");
    const batchId = await openReturnBatch();
    await client.query(
      `
      SELECT receive_return_receipt(
        $1::bigint, NULL::bigint, $2::bigint, '564152691000052',
        'customer_return'::return_kind, 'wrong_item'::return_reason,
        NULL, NULL::bigint,
        $3::jsonb,
        $4::bigint
      )
      `,
      [
        partial.shipmentId,
        batchId,
        JSON.stringify([
          { order_line_id: Number(partial.lineId), qty_sellable: 1, qty_damaged: 0, qty_missing: 0 },
        ]),
        actor,
      ],
    );
    const partialOrder = await client.query<{ status: string; conflict: boolean }>(
      `
      SELECT o.status::text, r.status_conflict AS conflict
      FROM orders AS o
      JOIN return_receipts AS r ON r.shipment_id = $2::bigint
      WHERE o.id = $1::bigint
      `,
      [partial.orderId, partial.shipmentId],
    );
    assert.deepEqual(partialOrder.rows[0], { status: "delivered", conflict: true });
    assert.equal(await onHand(partial.skuId ?? "", "WH"), 3);

    const full = await dispatchReturnParcel({
      phone: "03008880053",
      orderNo: "T-RET-FULL",
      skuCode: "SEL-9110A",
      cn: "564152691000053",
      qty: 1,
      opening: 2,
    });
    await addStatus(full.orderId, "dispatched", "delivered");
    await client.query(
      `
      SELECT receive_return_receipt(
        $1::bigint, NULL::bigint, $2::bigint, '564152691000053',
        'customer_return'::return_kind, 'wrong_item'::return_reason,
        NULL, NULL::bigint, $3::jsonb, $4::bigint
      )
      `,
      [
        full.shipmentId,
        batchId,
        JSON.stringify([
          { order_line_id: Number(full.lineId), qty_sellable: 1, qty_damaged: 0, qty_missing: 0 },
        ]),
        actor,
      ],
    );
    const fullOrder = await client.query<{ status: string; source: string }>(
      `
      SELECT o.status::text, h.change_source AS source
      FROM orders AS o
      JOIN order_status_history AS h ON h.order_id = o.id AND h.to_status = 'returned'
      WHERE o.id = $1::bigint
      `,
      [full.orderId],
    );
    assert.deepEqual(fullOrder.rows[0], { status: "returned", source: "returns_scan" });

    const unknown = await dispatchReturnParcel({
      phone: "03008880054",
      orderNo: "T-RET-NOSKU",
      cn: "564152691000054",
      skuText: "EXAMPLE: SKU missing",
    });
    await client.query(
      `
      SELECT receive_return_receipt(
        $1::bigint, NULL::bigint, $2::bigint, '564152691000054',
        'courier_rto'::return_kind, 'unknown'::return_reason,
        NULL, NULL::bigint, $3::jsonb, $4::bigint
      )
      `,
      [
        unknown.shipmentId,
        batchId,
        JSON.stringify([
          { order_line_id: Number(unknown.lineId), qty_sellable: 1, qty_damaged: 0, qty_missing: 0 },
        ]),
        actor,
      ],
    );
    const unknownStock = await client.query<{ n: number; status: string }>(
      `
      SELECT
        (SELECT count(*)::int FROM stock_movements WHERE order_line_id = $1::bigint AND movement_type = 'return_receipt') AS n,
        (SELECT status::text FROM orders WHERE id = $2::bigint) AS status
      `,
      [unknown.lineId, unknown.orderId],
    );
    assert.equal(unknownStock.rows[0]?.n, 0);
    assert.equal(unknownStock.rows[0]?.status, "returned");
  });

  it("links a not-found CN after the shipment is booked and can close one without stock", async () => {
    const actor = await actorId();
    const batchId = await openReturnBatch();
    const cn = "MX7591000088";
    const scanned = await client.query<{ queue_id: string }>(
      `SELECT queue_id::text FROM record_return_scan($1::bigint, $2, $3::bigint, NULL)`,
      [batchId, cn, actor],
    );
    const queueId = scanned.rows[0]?.queue_id;
    assert.ok(queueId);
    const before = await client.query<{ exists_now: boolean }>(
      `SELECT shipment_exists_now AS exists_now FROM returns_not_found_open WHERE id = $1::bigint`,
      [queueId],
    );
    assert.equal(before.rows[0]?.exists_now, false);

    const parcel = await dispatchReturnParcel({
      phone: "03008880055",
      orderNo: "T-RET-LINK",
      skuCode: "SEL-9111A",
      cn,
      courier: "leopards",
      qty: 1,
      opening: 2,
    });
    const ready = await client.query<{ exists_now: boolean }>(
      `SELECT shipment_exists_now AS exists_now FROM returns_not_found_open WHERE id = $1::bigint`,
      [queueId],
    );
    assert.equal(ready.rows[0]?.exists_now, true);
    const whBefore = await onHand(parcel.skuId ?? "", "WH");

    await client.query(
      `
      SELECT link_return_not_found(
        $1::bigint, $2::bigint, $3::bigint, $4,
        'courier_rto'::return_kind, 'unknown'::return_reason,
        NULL, NULL::bigint, $5::jsonb, $6::bigint, 'linked in test'
      )
      `,
      [
        queueId,
        parcel.shipmentId,
        batchId,
        cn,
        JSON.stringify([
          { order_line_id: Number(parcel.lineId), qty_sellable: 1, qty_damaged: 0, qty_missing: 0 },
        ]),
        actor,
      ],
    );
    const linked = await client.query<{ status: string; order_status: string }>(
      `
      SELECT q.status::text, o.status::text AS order_status
      FROM return_not_found_queue AS q
      JOIN orders AS o ON o.id = $2::bigint
      WHERE q.id = $1::bigint
      `,
      [queueId, parcel.orderId],
    );
    assert.deepEqual(linked.rows[0], { status: "linked", order_status: "returned" });
    assert.equal(await onHand(parcel.skuId ?? "", "WH"), whBefore + 1);
    const stillOpen = await client.query(
      `SELECT 1 FROM returns_not_found_open WHERE cn_norm = $1`,
      [cn],
    );
    assert.equal(stillOpen.rowCount, 0);

    const other = await client.query<{ queue_id: string }>(
      `SELECT queue_id::text FROM record_return_scan($1::bigint, 'MX7591000077', $2::bigint, NULL)`,
      [batchId, actor],
    );
    await client.query(
      `SELECT resolve_return_not_found($1::bigint, 'scan_error', 'incomplete label', $2::bigint)`,
      [other.rows[0]?.queue_id, actor],
    );
    const closed = await client.query<{ status: string }>(
      `SELECT status::text FROM return_not_found_queue WHERE id = $1::bigint`,
      [other.rows[0]?.queue_id],
    );
    assert.equal(closed.rows[0]?.status, "scan_error");
    const hidden = await client.query(
      `SELECT 1 FROM returns_not_found_open WHERE id = $1::bigint`,
      [other.rows[0]?.queue_id],
    );
    assert.equal(hidden.rowCount, 0);
  });
});
