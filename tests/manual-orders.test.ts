import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  computedCod,
  lowStockMessage,
  orderSaleAmount,
  orderWriteError,
} from "../src/lib/order-desk-format";
import { acceptShopifyWebhook } from "../src/lib/shopify-order";
loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("manual order amounts", () => {
  it("computes sale, COD, and a low-stock warning without blocking", () => {
    const sale = orderSaleAmount(
      [{ qty: 2, unitPrice: "2450.00", lineDiscount: "0.00" }],
      "100.00",
    );
    assert.equal(sale, 4800);
    assert.equal(computedCod(sale, 500, "cod"), 4300);
    assert.equal(computedCod(sale, 500, "bank_prepaid"), 0);
    assert.equal(lowStockMessage("SEL-1032B", 1, 2), "Stock kam hai: SEL-1032B available 1, order 2");
    assert.equal(lowStockMessage("SEL-1032B", 2, 2), null);
    assert.equal(orderWriteError(new Error("yeh order pehle enter ho chuka hai")), "yeh order pehle enter ho chuka hai");
  });
});

describe("manual orders, status actions, and delivery", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-manual-orders-test" });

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

  async function actorId(): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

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

  async function ensureSku(code: string, qty: number): Promise<string> {
    const productCode = code.replace(/-[0-9]+$/, "");
    const design = productCode.replace(/[A-Z]$/, "");
    await client.query(
      `INSERT INTO products (product_code, design_code, name, notes)
       VALUES ($1, $2, 'EXAMPLE desk suit', 'EXAMPLE: manual order test')
       ON CONFLICT (product_code) DO NOTHING`,
      [productCode, design],
    );
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code, colour_no, notes)
       SELECT id, $2, CASE WHEN $2 ~ '-[0-9]+$' THEN substring($2 FROM '([0-9]+)$')::smallint ELSE NULL END,
              'EXAMPLE: manual order test'
       FROM products WHERE product_code = $1
       ON CONFLICT (sku_code) DO UPDATE SET notes = EXCLUDED.notes
       RETURNING id::text AS id`,
      [productCode, code],
    );
    const skuId = sku.rows[0]?.id;
    assert.ok(skuId);
    const actor = await actorId();
    const wh = await client.query<{ id: string }>(`SELECT id::text FROM stock_locations WHERE code = 'WH'`);
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, $3, $4, 'EXAMPLE: desk stock', now(), $5::bigint)`,
      [skuId, wh.rows[0]?.id, qty, `opening:desk:${code}`, actor],
    );
    return skuId;
  }

  async function createOrder(args: {
    skuId: string;
    phone?: string;
    confirm?: boolean;
    key?: string;
    ref?: string | null;
    qty?: number;
  }): Promise<string> {
    const actor = await actorId();
    const result = await client.query<{ id: string }>(
      `SELECT create_manual_order(
         'whatsapp', $1, 'Ayesha Desk', 'Lahore', '12 Example Street',
         'cod', 0, 0, 'EXAMPLE: desk order', $2,
         $3::jsonb, $4, $5, $6::bigint, DATE '2026-12-20'
       )::text AS id`,
      [
        args.phone ?? "03009181001",
        args.ref ?? null,
        JSON.stringify([{ sku_id: args.skuId, qty: args.qty ?? 1, unit_price: "2450.00", line_discount: "0" }]),
        args.confirm ?? false,
        args.key ?? `desk-key-${Math.random().toString(16).slice(2, 10)}`,
        actor,
      ],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function dispatchCourier(orderId: string, cn: string): Promise<string> {
    const actor = await actorId();
    const courier = await client.query<{ id: string }>(`SELECT id::text FROM couriers WHERE code = 'mnp'`);
    const booked = await client.query<{ id: string }>(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', $2::bigint, NULL, $3, false, NULL, $4::bigint)::text AS id`,
      [orderId, courier.rows[0]?.id, cn, actor],
    );
    const shipmentId = booked.rows[0]?.id;
    assert.ok(shipmentId);
    const sheet = await client.query<{ id: string }>(
      `SELECT create_loadsheet($1::bigint, NULL, $2::bigint)::text AS id`,
      [courier.rows[0]?.id, actor],
    );
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, ARRAY[$2::bigint], $3::bigint)`, [
      sheet.rows[0]?.id,
      shipmentId,
      actor,
    ]);
    await client.query(
      `SELECT hand_over_loadsheet($1::bigint, 'M&P rider', timestamptz '2026-12-21 15:00:00+05', $2::bigint)`,
      [sheet.rows[0]?.id, actor],
    );
    return shipmentId;
  }

  it("saves a WhatsApp order as Placed, reuses the phone, and confirms without deducting stock", async () => {
    const skuId = await ensureSku("SEL-9181A", 4);
    const first = await createOrder({ skuId, confirm: false, key: "desk-place-01" });
    const again = await createOrder({ skuId, confirm: false, key: "desk-place-01" });
    assert.equal(again, first);

    const placed = await client.query<{
      order_no: string;
      status: string;
      phone: string;
      sale: string;
      cod: string;
      changed_by: string | null;
    }>(
      `SELECT o.order_no, o.status::text, c.phone_norm AS phone, o.sale_amount::text AS sale,
              o.cod_amount::text AS cod, h.changed_by::text
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       JOIN order_status_history h ON h.order_id = o.id AND h.from_status IS NULL
       WHERE o.id = $1::bigint`,
      [first],
    );
    assert.match(placed.rows[0]?.order_no ?? "", /^M-[0-9]{6}$/);
    assert.equal(placed.rows[0]?.status, "placed");
    assert.equal(placed.rows[0]?.phone, "03009181001");
    assert.equal(placed.rows[0]?.sale, "2450.00");
    assert.equal(placed.rows[0]?.cod, "2450.00");
    assert.equal(placed.rows[0]?.changed_by, await actorId());

    const stockBefore = await client.query<{ qty: string }>(
      `SELECT qty_available::text AS qty FROM stock_current WHERE sku_id = $1::bigint`,
      [skuId],
    );
    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [first, await actorId()]);
    const confirmed = await client.query<{ status: string; source: string }>(
      `SELECT o.status::text, h.change_source AS source
       FROM orders o
       JOIN order_status_history h ON h.order_id = o.id AND h.to_status = 'confirmed'
       WHERE o.id = $1::bigint`,
      [first],
    );
    assert.deepEqual(confirmed.rows[0], { status: "confirmed", source: "user" });
    const stockAfter = await client.query<{ qty: string }>(
      `SELECT qty_available::text AS qty FROM stock_current WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(stockAfter.rows[0]?.qty, stockBefore.rows[0]?.qty);

    const second = await createOrder({ skuId, phone: "0300-9181001", confirm: true, key: "desk-reuse-02" });
    const customers = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM customers WHERE phone_norm = '03009181001'`,
    );
    assert.equal(customers.rows[0]?.n, 1);
    const reused = await client.query<{ status: string }>(`SELECT status::text FROM orders WHERE id = $1::bigint`, [second]);
    assert.equal(reused.rows[0]?.status, "confirmed");
  });

  it("rejects a free-text SKU, a bad phone, and a duplicate message id, and keeps imported M- numbers unique", async () => {
    const skuId = await ensureSku("SEL-9182A", 2);
    await client.query(
      `INSERT INTO customers (phone_norm, name) VALUES ('03009181002', 'Imported') ON CONFLICT DO NOTHING`,
    );
    await client.query(
      `INSERT INTO orders (order_no, channel, customer_id, order_date, status, sale_amount, payment_mode)
       VALUES ('M-009050', 'manual', (SELECT id FROM customers WHERE phone_norm = '03009181002'), DATE '2026-11-02', 'placed', 100, 'cod')`,
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       SELECT id, NULL, 'placed', 'import' FROM orders WHERE order_no = 'M-009050'`,
    );

    const created = await createOrder({ skuId, phone: "03009181003", key: "desk-next-03" });
    const no = await client.query<{ order_no: string }>(`SELECT order_no FROM orders WHERE id = $1::bigint`, [created]);
    assert.equal(no.rows[0]?.order_no, "M-009051");

    await expectDbError(
      `SELECT create_manual_order(
         'whatsapp', '0421112222', 'Ayesha', 'Lahore', 'Street',
         'cod', 0, 0, NULL, NULL, $1::jsonb, false, 'desk-bad-phone', $2::bigint
       )`,
      [JSON.stringify([{ sku_id: skuId, qty: 1, unit_price: "100", line_discount: "0" }]), await actorId()],
      /Pakistani mobile/,
    );
    await expectDbError(
      `SELECT create_manual_order(
         'whatsapp', '03009181004', 'Ayesha', 'Lahore', 'Street',
         'cod', 0, 0, NULL, NULL, $1::jsonb, false, 'desk-bad-sku', $2::bigint
       )`,
      [JSON.stringify([{ sku_id: "999999", qty: 1, unit_price: "100", line_discount: "0" }]), await actorId()],
      /pick a SKU/,
    );

    await createOrder({ skuId, phone: "03009181005", key: "desk-ref-05", ref: "WA-9182" });
    await expectDbError(
      `SELECT create_manual_order(
         'whatsapp', '03009181006', 'Ayesha', 'Lahore', 'Street',
         'cod', 0, 0, NULL, 'WA-9182', $1::jsonb, false, 'desk-ref-06', $2::bigint
       )`,
      [JSON.stringify([{ sku_id: skuId, qty: 1, unit_price: "100", line_discount: "0" }]), await actorId()],
      /yeh order pehle enter ho chuka hai/,
    );
  });

  it("confirms, flags cancel pending, cancels with a reason, and corrects a manual order before booking", async () => {
    const skuId = await ensureSku("SEL-9183A", 5);
    const orderId = await createOrder({ skuId, phone: "03009181007", key: "desk-act-07" });
    const actor = await actorId();

    await client.query(`SELECT set_order_cancel_pending($1::bigint, true, $2::bigint)`, [orderId, actor]);
    const flagged = await client.query<{ cancel_pending: boolean; status: string }>(
      `SELECT cancel_pending, status::text FROM orders WHERE id = $1::bigint`,
      [orderId],
    );
    assert.equal(flagged.rows[0]?.cancel_pending, true);
    assert.equal(flagged.rows[0]?.status, "placed");

    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [orderId, actor]);
    await client.query(
      `SELECT correct_manual_order(
         $1::bigint, '03009181007', 'Ayesha Desk', 'Karachi', '99 Example Road',
         'cod', 100, 50, 'EXAMPLE: corrected', NULL,
         $2::jsonb, $3::bigint
       )`,
      [
        orderId,
        JSON.stringify([{ sku_id: skuId, qty: 2, unit_price: "2000.00", line_discount: "0" }]),
        actor,
      ],
    );
    const corrected = await client.query<{ city: string; sale: string; qty: number; live: number }>(
      `SELECT o.ship_city AS city, o.sale_amount::text AS sale, ol.qty,
              (SELECT count(*)::int FROM order_lines WHERE order_id = o.id AND removed_at IS NULL) AS live
       FROM orders o
       JOIN order_lines ol ON ol.order_id = o.id AND ol.removed_at IS NULL
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.equal(corrected.rows[0]?.city, "Karachi");
    assert.equal(corrected.rows[0]?.sale, "3950.00");
    assert.equal(corrected.rows[0]?.qty, 2);
    assert.equal(corrected.rows[0]?.live, 1);

    await expectDbError(`SELECT cancel_order($1::bigint, '  ', $2::bigint)`, [orderId, actor], /reason/);
    await client.query(`SELECT cancel_order($1::bigint, 'Customer cancelled', $2::bigint)`, [orderId, actor]);
    const cancelled = await client.query<{ status: string; detail: string; pending: boolean }>(
      `SELECT o.status::text, h.source_detail AS detail, o.cancel_pending AS pending
       FROM orders o
       JOIN order_status_history h ON h.order_id = o.id AND h.to_status = 'cancelled'
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.deepEqual(cancelled.rows[0], { status: "cancelled", detail: "Customer cancelled", pending: false });
  });

  it("does not let a later Shopify sync undo a local confirm or cancel", async () => {
    await client.query(
      `INSERT INTO products (product_code, design_code, name, notes)
       VALUES ('SEL-9184A', 'SEL-9184', 'EXAMPLE sync suit', 'EXAMPLE: shopify desk')`,
    );
    await client.query(
      `INSERT INTO skus (product_id, sku_code, shopify_variant_id, notes)
       SELECT id, 'SEL-9184A', 91843001, 'EXAMPLE: shopify desk' FROM products WHERE product_code = 'SEL-9184A'`,
    );
    const payload = {
      id: 9184001,
      admin_graphql_api_id: "gid://shopify/Order/9184001",
      name: "#9184",
      order_number: 9184,
      created_at: "2026-12-02T10:00:00+05:00",
      updated_at: "2026-12-02T10:05:00+05:00",
      cancelled_at: null,
      currency: "PKR",
      financial_status: "pending",
      fulfillment_status: null,
      tags: "",
      note: "EXAMPLE: shopify desk",
      current_total_price: "4500.00",
      current_total_discounts: "0.00",
      total_outstanding: "4500.00",
      payment_gateway_names: ["Cash on Delivery (COD)"],
      phone: "03009184001",
      customer: {
        id: 91841001,
        admin_graphql_api_id: "gid://shopify/Customer/91841001",
        first_name: "Ayesha",
        last_name: "Khan",
        phone: "+923009184001",
      },
      shipping_address: {
        name: "Ayesha Khan",
        phone: "03009184001",
        city: "Lahore",
        address1: "12 Example Street",
      },
      line_items: [
        {
          id: 91842001,
          admin_graphql_api_id: "gid://shopify/LineItem/91842001",
          variant_id: 91843001,
          title: "Handmade chiffon",
          quantity: 1,
          current_quantity: 1,
          sku: "SEL-9184A",
          price: "4500.00",
          total_discount: "0.00",
        },
      ],
    };
    const created = await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify(payload),
      topic: "orders/create",
      webhookId: "wh-9184-create",
      shopDomain: "example-selection.myshopify.com",
    });
    assert.equal(created.httpStatus, 200);
    const order = await client.query<{ id: string }>(`SELECT id::text FROM orders WHERE order_no = '#9184'`);
    const orderId = order.rows[0]?.id;
    assert.ok(orderId);
    const actor = await actorId();
    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [orderId, actor]);

    await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({ ...payload, updated_at: "2026-12-03T10:00:00+05:00" }),
      topic: "orders/updated",
      webhookId: "wh-9184-keep-confirm",
      shopDomain: "example-selection.myshopify.com",
    });
    const stillConfirmed = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1::bigint`,
      [orderId],
    );
    assert.equal(stillConfirmed.rows[0]?.status, "confirmed");

    await client.query(`SELECT cancel_order($1::bigint, 'Cancelled in the office', $2::bigint)`, [orderId, actor]);
    await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({ ...payload, updated_at: "2026-12-04T10:00:00+05:00" }),
      topic: "orders/updated",
      webhookId: "wh-9184-keep-cancel",
      shopDomain: "example-selection.myshopify.com",
    });
    const stillCancelled = await client.query<{ status: string }>(
      `SELECT status::text FROM orders WHERE id = $1::bigint`,
      [orderId],
    );
    assert.equal(stillCancelled.rows[0]?.status, "cancelled");

    await expectDbError(
      `SELECT correct_manual_order(
         $1::bigint, '03009184001', 'Ayesha', 'Lahore', 'Street',
         'cod', 0, 0, NULL, NULL, $2::jsonb, $3::bigint
       )`,
      [orderId, JSON.stringify([{ sku_id: "1", qty: 1, unit_price: "1", line_discount: "0" }]), actor],
      /Shopify order fields stay read-only|order was not found|cancelled/,
    );
  });

  it("marks several dispatched parcels delivered on a chosen date, and a later tracking apply is harmless", async () => {
    const skuId = await ensureSku("SEL-9185A", 6);
    const first = await createOrder({ skuId, phone: "03009181008", confirm: true, key: "desk-del-08" });
    const second = await createOrder({ skuId, phone: "03009181009", confirm: true, key: "desk-del-09" });
    const shipA = await dispatchCourier(first, "564152699181001");
    const shipB = await dispatchCourier(second, "564152699181002");
    const actor = await actorId();

    const one = await client.query<{ result: string }>(
      `SELECT mark_parcel_delivered($1::bigint, DATE '2026-12-22', $2::bigint) AS result`,
      [shipA, actor],
    );
    const two = await client.query<{ result: string }>(
      `SELECT mark_parcel_delivered($1::bigint, DATE '2026-12-22', $2::bigint) AS result`,
      [shipB, actor],
    );
    assert.equal(one.rows[0]?.result, "applied");
    assert.equal(two.rows[0]?.result, "applied");

    const delivered = await client.query<{ status: string; ship: string; day: string; pay: string }>(
      `SELECT o.status::text, s.status::text AS ship, (h.changed_at AT TIME ZONE 'Asia/Karachi')::date::text AS day,
              o.payment_status::text AS pay
       FROM orders o
       JOIN shipment_orders so ON so.order_id = o.id AND so.is_active
       JOIN shipments s ON s.id = so.shipment_id
       JOIN order_status_history h ON h.order_id = o.id AND h.to_status = 'delivered'
       WHERE o.id = $1::bigint`,
      [first],
    );
    assert.equal(delivered.rows[0]?.status, "delivered");
    assert.equal(delivered.rows[0]?.ship, "delivered");
    assert.equal(delivered.rows[0]?.day, "2026-12-22");
    assert.equal(delivered.rows[0]?.pay, "pending");

    const again = await client.query<{ result: string }>(
      `SELECT mark_parcel_delivered($1::bigint, DATE '2026-12-23', $2::bigint) AS result`,
      [shipA, actor],
    );
    assert.equal(again.rows[0]?.result, "unchanged");

    await client.query(
      `INSERT INTO shipment_tracking_events (
         shipment_id, event_at, courier_status_raw, mapped_status, source, event_key, recorded_by
       ) VALUES (
         $1::bigint, timestamptz '2026-12-23 09:00:00+05', 'DELIVERED', 'delivered', 'api', 'api-late-9185', $2::bigint
       )`,
      [shipA, actor],
    );
    const tracked = await client.query<{ result: string }>(
      `SELECT apply_tracking_status($1::bigint, $2::bigint) AS result`,
      [shipA, actor],
    );
    assert.ok(["held", "unchanged", "applied"].includes(tracked.rows[0]?.result ?? ""));
    const after = await client.query<{ status: string; n: number }>(
      `SELECT o.status::text, (SELECT count(*)::int FROM order_status_history WHERE order_id = o.id AND to_status = 'delivered') AS n
       FROM orders o WHERE o.id = $1::bigint`,
      [first],
    );
    assert.equal(after.rows[0]?.status, "delivered");
    assert.equal(after.rows[0]?.n, 1);
  });

  it("flags a dispatched parcel returned by the courier and leaves Returned to the warehouse scan", async () => {
    const skuId = await ensureSku("SEL-9186A", 3);
    const orderId = await createOrder({ skuId, phone: "03009181010", confirm: true, key: "desk-ret-10" });
    const shipmentId = await dispatchCourier(orderId, "564152699181003");
    const actor = await actorId();
    const flagged = await client.query<{ result: string }>(
      `SELECT mark_parcel_courier_returned($1::bigint, $2::bigint) AS result`,
      [shipmentId, actor],
    );
    assert.equal(flagged.rows[0]?.result, "applied");
    const row = await client.query<{ status: string; ship: string; flagged: boolean }>(
      `SELECT o.status::text, s.status::text AS ship, o.courier_returned_at IS NOT NULL AS flagged
       FROM orders o
       JOIN shipment_orders so ON so.order_id = o.id AND so.is_active
       JOIN shipments s ON s.id = so.shipment_id
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.deepEqual(row.rows[0], { status: "dispatched", ship: "returned", flagged: true });
    const again = await client.query<{ result: string }>(
      `SELECT mark_parcel_courier_returned($1::bigint, $2::bigint) AS result`,
      [shipmentId, actor],
    );
    assert.equal(again.rows[0]?.result, "unchanged");
  });

  it("keeps exchange and manual order numbers apart, and refuses to correct an exchange as a manual order", async () => {
    const skuId = await ensureSku("SEL-9187A", 4);
    const manualId = await createOrder({ skuId, phone: "03009181011", confirm: true, key: "desk-ex-11" });
    const manualNo = await client.query<{ order_no: string }>(`SELECT order_no FROM orders WHERE id = $1::bigint`, [manualId]);
    const exchangeNo = await client.query<{ order_no: string }>(`SELECT next_manual_order_no() AS order_no`);
    assert.notEqual(exchangeNo.rows[0]?.order_no, manualNo.rows[0]?.order_no);

    const customer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name) VALUES ('03009181012', 'EXAMPLE exchange') RETURNING id::text`,
    );
    const exchange = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, customer_id, order_date, status, sale_amount, payment_mode,
         exchange_reason, original_order_no_raw
       ) VALUES (
         $1, 'manual', $2::bigint, DATE '2026-12-20', 'confirmed', 200, 'cod',
         'customer_choice', '#9001'
       )
       RETURNING id::text`,
      [exchangeNo.rows[0]?.order_no, customer.rows[0]?.id],
    );
    const exchangeId = exchange.rows[0]?.id;
    assert.ok(exchangeId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, NULL, 'confirmed', 'user')`,
      [exchangeId],
    );
    await expectDbError(
      `SELECT correct_manual_order(
         $1::bigint, '03009181012', 'Ayesha', 'Lahore', 'Street',
         'cod', 0, 0, NULL, NULL, $2::jsonb, $3::bigint
       )`,
      [exchangeId, JSON.stringify([{ sku_id: skuId, qty: 1, unit_price: "1", line_discount: "0" }]), await actorId()],
      /Exchange screen/,
    );
    await client.query(`SELECT cancel_order($1::bigint, 'Customer changed mind', $2::bigint)`, [
      exchangeId,
      await actorId(),
    ]);
    const cancelled = await client.query<{ status: string }>(`SELECT status::text FROM orders WHERE id = $1::bigint`, [
      exchangeId,
    ]);
    assert.equal(cancelled.rows[0]?.status, "cancelled");
  });

  it("does not let a Shopify sync clear a local cancel-pending flag", async () => {
    await client.query(
      `INSERT INTO products (product_code, design_code, name, notes)
       VALUES ('SEL-9188A', 'SEL-9188', 'EXAMPLE sync suit', 'EXAMPLE: shopify desk')`,
    );
    await client.query(
      `INSERT INTO skus (product_id, sku_code, shopify_variant_id, notes)
       SELECT id, 'SEL-9188A', 91883001, 'EXAMPLE: shopify desk' FROM products WHERE product_code = 'SEL-9188A'`,
    );
    const payload = {
      id: 9188001,
      admin_graphql_api_id: "gid://shopify/Order/9188001",
      name: "#9188",
      order_number: 9188,
      created_at: "2026-12-02T10:00:00+05:00",
      updated_at: "2026-12-02T10:05:00+05:00",
      cancelled_at: null,
      currency: "PKR",
      financial_status: "pending",
      fulfillment_status: null,
      tags: "",
      note: "EXAMPLE: shopify desk",
      current_total_price: "4500.00",
      current_total_discounts: "0.00",
      total_outstanding: "4500.00",
      payment_gateway_names: ["Cash on Delivery (COD)"],
      phone: "03009188001",
      customer: {
        id: 91881001,
        admin_graphql_api_id: "gid://shopify/Customer/91881001",
        first_name: "Ayesha",
        last_name: "Khan",
        phone: "+923009188001",
      },
      shipping_address: {
        name: "Ayesha Khan",
        phone: "03009188001",
        city: "Lahore",
        address1: "12 Example Street",
      },
      line_items: [
        {
          id: 91882001,
          admin_graphql_api_id: "gid://shopify/LineItem/91882001",
          variant_id: 91883001,
          title: "Handmade chiffon",
          quantity: 1,
          current_quantity: 1,
          sku: "SEL-9188A",
          price: "4500.00",
          total_discount: "0.00",
        },
      ],
    };
    await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify(payload),
      topic: "orders/create",
      webhookId: "wh-9188-create",
      shopDomain: "example-selection.myshopify.com",
    });
    const order = await client.query<{ id: string }>(`SELECT id::text FROM orders WHERE order_no = '#9188'`);
    const orderId = order.rows[0]?.id;
    assert.ok(orderId);
    await client.query(`SELECT set_order_cancel_pending($1::bigint, true, $2::bigint)`, [orderId, await actorId()]);
    await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({ ...payload, updated_at: "2026-12-03T10:00:00+05:00", tags: "" }),
      topic: "orders/updated",
      webhookId: "wh-9188-keep-pending",
      shopDomain: "example-selection.myshopify.com",
    });
    const kept = await client.query<{ cancel_pending: boolean; status: string }>(
      `SELECT cancel_pending, status::text FROM orders WHERE id = $1::bigint`,
      [orderId],
    );
    assert.equal(kept.rows[0]?.cancel_pending, true);
    assert.equal(kept.rows[0]?.status, "placed");
  });
});
