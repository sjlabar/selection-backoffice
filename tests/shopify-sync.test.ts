import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  shopifyHmacMatches,
  shopifyWebhookHmac,
  verifyShopifyWebhook,
  type ShopifyOrderTopic,
} from "../src/lib/shopify-hmac";
import { mapRestOrder, tagsHaveCancelPending } from "../src/lib/shopify-map";
import { ShopifyMapError, resolveShopifyCancelReview } from "../src/lib/shopify-mapping";
import { acceptShopifyWebhook } from "../src/lib/shopify-order";
import {
  ORDER_LINE_ITEMS,
  ORDERS_UPDATED_SINCE,
  assertReadOnlyShopifyDocument,
  parseShopifySince,
  postShopifyGraphql,
  runShopifyOrderPoll,
  shopifyOrderSearch,
  type ShopifyFetch,
} from "../src/lib/shopify-graphql";
import { PRODUCT_VARIANTS, PRODUCTS_CATALOG } from "../src/lib/shopify-products";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const SECRET = "fixture-webhook-secret";
const SHOP = "example-selection.myshopify.com";

function restOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9180001,
    admin_graphql_api_id: "gid://shopify/Order/9180001",
    name: "#9180",
    order_number: 9180,
    created_at: "2026-11-02T10:00:00+05:00",
    updated_at: "2026-11-02T10:05:00+05:00",
    cancelled_at: null,
    currency: "PKR",
    financial_status: "pending",
    fulfillment_status: null,
    tags: "",
    note: "EXAMPLE: shopify sync fixture",
    current_total_price: "4500.00",
    current_total_discounts: "500.00",
    total_outstanding: "4500.00",
    payment_gateway_names: ["Cash on Delivery (COD)"],
    phone: "03009180001",
    customer: {
      id: 91801001,
      admin_graphql_api_id: "gid://shopify/Customer/91801001",
      first_name: "Ayesha",
      last_name: "Khan",
      phone: "+923009180001",
    },
    shipping_address: {
      name: "Ayesha Khan",
      phone: "03009180001",
      city: "Lahore",
      address1: "12 Example Street",
      address2: "Gulberg",
    },
    line_items: [restLine()],
    ...overrides,
  };
}

function restLine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 91802001,
    admin_graphql_api_id: "gid://shopify/LineItem/91802001",
    variant_id: 91803001,
    title: "Handmade chiffon",
    quantity: 1,
    current_quantity: 1,
    sku: "SEL-9180A",
    price: "5000.00",
    total_discount: "500.00",
    ...overrides,
  };
}

describe("shopify webhook checks", () => {
  it("accepts the HMAC of the raw body and rejects a different body or secret", () => {
    const body = JSON.stringify(restOrder());
    const hmac = shopifyWebhookHmac(body, SECRET);
    assert.equal(shopifyHmacMatches(body, SECRET, hmac), true);
    assert.equal(shopifyHmacMatches(`${body} `, SECRET, hmac), false);
    assert.equal(shopifyHmacMatches(body, "other-secret", hmac), false);
    assert.equal(shopifyHmacMatches(body, SECRET, null), false);
  });

  it("ignores a topic it does not handle and rejects a bad signature before any order work", () => {
    const rawBody = JSON.stringify(restOrder());
    const hmac = shopifyWebhookHmac(rawBody, SECRET);
    const ok = verifyShopifyWebhook({
      rawBody,
      hmacHeader: hmac,
      secret: SECRET,
      topic: "orders/create",
      webhookId: "wh-9180",
      shopDomain: SHOP,
      configuredStore: SHOP,
    });
    assert.equal(ok.ok, true);
    const ignored = verifyShopifyWebhook({
      rawBody,
      hmacHeader: hmac,
      secret: SECRET,
      topic: "orders/paid",
      webhookId: "wh-9180",
      shopDomain: SHOP,
      configuredStore: SHOP,
    });
    assert.equal(ignored.ok, false);
    if (!ignored.ok) {
      assert.equal(ignored.status, 200);
      assert.equal(ignored.ignored, true);
    }
    const missing = verifyShopifyWebhook({
      rawBody,
      hmacHeader: hmac,
      secret: "",
      topic: "orders/create",
      webhookId: "wh-9180",
      shopDomain: SHOP,
      configuredStore: null,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 500);
    const wrongShop = verifyShopifyWebhook({
      rawBody,
      hmacHeader: hmac,
      secret: SECRET,
      topic: "orders/updated",
      webhookId: "wh-9180",
      shopDomain: "other-shop.myshopify.com",
      configuredStore: SHOP,
    });
    assert.equal(wrongShop.ok, false);
    if (!wrongShop.ok) assert.equal(wrongShop.status, 401);
  });

  it("maps a realistic order: #8972, amounts, and the Cancel Pending tag", () => {
    const mapped = mapRestOrder(
      restOrder({
        id: 8972,
        admin_graphql_api_id: "gid://shopify/Order/8972",
        name: "#8972",
        order_number: 8972,
        tags: "VIP, Cancel Pending (tag)",
        current_total_price: "4500.00",
        current_total_discounts: "500.00",
      }),
    );
    assert.equal(mapped.orderNo, "#8972");
    assert.equal(mapped.shopifyOrderId, "8972");
    assert.equal(mapped.totalPrice, "4500.00");
    assert.equal(mapped.totalDiscounts, "500.00");
    assert.equal(tagsHaveCancelPending(mapped.tags), true);
    assert.equal(mapped.lines[0]?.variantId, "91803001");
    assert.equal(mapped.currency, "PKR");
  });
});

describe("shopify poll request", () => {
  it("treats a date as midnight in Asia/Karachi and asks for every order status", () => {
    const since = parseShopifySince("2026-11-01");
    assert.ok(since);
    assert.equal(since.toISOString(), "2026-10-31T19:00:00.000Z");
    const search = shopifyOrderSearch(since);
    assert.match(search, /updated_at:>='2026-10-31T19:00:00.000Z'/);
    assert.match(search, /status:open/);
    assert.match(search, /status:closed/);
    assert.match(search, /status:cancelled/);
    assert.equal(parseShopifySince("2026-02-31"), null);
  });

  it("refuses a mutation and does not call fetch", async () => {
    assertReadOnlyShopifyDocument(ORDERS_UPDATED_SINCE, "OrdersUpdatedSince");
    assertReadOnlyShopifyDocument(ORDER_LINE_ITEMS, "OrderLineItems");
    assertReadOnlyShopifyDocument(PRODUCTS_CATALOG, "ProductsCatalog");
    assertReadOnlyShopifyDocument(PRODUCT_VARIANTS, "ProductVariants");
    assert.match(ORDERS_UPDATED_SINCE, /sortKey: UPDATED_AT/);
    assert.match(PRODUCTS_CATALOG, /inventoryItem/);
    assert.doesNotMatch(ORDERS_UPDATED_SINCE, /\bmutation\b/i);
    assert.doesNotMatch(PRODUCTS_CATALOG, /\bmutation\b/i);
    assert.doesNotMatch(PRODUCT_VARIANTS, /\bmutation\b/i);
    let called = false;
    const fetchImpl: ShopifyFetch = async () => {
      called = true;
      throw new Error("fetch should not run");
    };
    await assert.rejects(
      () =>
        postShopifyGraphql({
          storeDomain: SHOP,
          token: "fixture-admin-token",
          document: "mutation OrdersUpdatedSince { orderCreate(input: {}) { order { id } } }",
          operationName: "OrdersUpdatedSince",
          variables: {},
          fetch: fetchImpl,
        }),
      /read-only/,
    );
    await assert.rejects(
      () =>
        postShopifyGraphql({
          storeDomain: "https://evil.example/admin",
          token: "fixture-admin-token",
          document: ORDERS_UPDATED_SINCE,
          operationName: "OrdersUpdatedSince",
          variables: { cursor: null, search: "updated_at:>='2026-11-01'" },
          fetch: fetchImpl,
        }),
      /myshopify\.com/,
    );
    assert.equal(called, false);
  });
});

describe("shopify order sync", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-sync-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query(`UPDATE app_settings SET value = '' WHERE key = 'shopify_order_cutover_at'`);
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function count(sql: string, params: unknown[] = []): Promise<number> {
    const result = await client.query<{ n: number }>(sql, params);
    return result.rows[0]?.n ?? 0;
  }

  async function ensureSku(): Promise<void> {
    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, design_code, name, notes)
       VALUES ('SEL-9180A', 'SEL-9180', 'EXAMPLE sync suit', 'EXAMPLE: shopify sync test')
       RETURNING id::text AS id`,
    );
    await client.query(
      `INSERT INTO skus (product_id, sku_code, colour_no, shopify_variant_id, notes)
       VALUES ($1::bigint, 'SEL-9180A', NULL, 91803001, 'EXAMPLE: shopify sync test')`,
      [product.rows[0]?.id],
    );
    await client.query(
      `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, note)
       SELECT id, 1650.00, DATE '2026-08-19', 'manual', 'EXAMPLE: shopify sync test'
       FROM skus WHERE sku_code = 'SEL-9180A'`,
    );
  }

  async function accept(body: Record<string, unknown>, webhookId: string, topic: ShopifyOrderTopic = "orders/create") {
    return acceptShopifyWebhook(client, {
      rawBody: JSON.stringify(body),
      topic,
      webhookId,
      shopDomain: SHOP,
    });
  }

  async function advance(orderId: string, fromStatus: string, toStatus: string): Promise<void> {
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
       VALUES ($1::bigint, $2::order_status, $3::order_status, 'user', 'EXAMPLE: test step')`,
      [orderId, fromStatus, toStatus],
    );
  }

  async function dispatchByHand(orderId: string): Promise<string> {
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    const booked = await client.query<{ id: string }>(
      `SELECT book_shipment(
         ARRAY[$1::bigint], 'hand_delivered'::delivery_method, NULL, NULL, NULL, false,
         'EXAMPLE: handed to the customer', $2::bigint
       )::text AS id`,
      [orderId, actorId],
    );
    const shipmentId = booked.rows[0]?.id;
    assert.ok(shipmentId);
    await client.query(`SELECT set_config('selection.shipment_status_write', '1', true)`);
    await client.query(
      `UPDATE shipments
       SET status = 'picked_up', picked_up_at = timestamptz '2026-11-08 11:00:00+05'
       WHERE id = $1::bigint`,
      [shipmentId],
    );
    await client.query(`SELECT set_config('selection.shipment_status_write', '', true)`);
    await client.query(`SELECT set_config('selection.dispatch_handover', '1', true)`);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
       VALUES ($1::bigint, 'confirmed', 'dispatched', 'courier', 'EXAMPLE: test handover')`,
      [orderId],
    );
    await client.query(`SELECT set_config('selection.dispatch_handover', '', true)`);
    return shipmentId;
  }

  it("upserts the customer and order, matches the variant, and logs Placed", async () => {
    await ensureSku();
    const created = await accept(restOrder(), "wh-9180-create");
    assert.equal(created.httpStatus, 200);
    assert.equal(created.body.action, "inserted");

    const order = await client.query<{
      order_no: string;
      status: string;
      sale_amount: string;
      discount_amount: string;
      payment_mode: string;
      cod_amount: string;
      cancel_pending: boolean;
      sku_code: string;
      unit_cost_snapshot: string;
      change_source: string;
      phone_norm: string;
      shopify_customer_id: string;
    }>(
      `SELECT
         o.order_no,
         o.status::text AS status,
         o.sale_amount::text AS sale_amount,
         o.discount_amount::text AS discount_amount,
         o.payment_mode::text AS payment_mode,
         o.cod_amount::text AS cod_amount,
         o.cancel_pending,
         s.sku_code,
         ol.unit_cost_snapshot::text AS unit_cost_snapshot,
         h.change_source,
         c.phone_norm,
         c.shopify_customer_id::text AS shopify_customer_id
       FROM orders AS o
       JOIN order_lines AS ol ON ol.order_id = o.id
       JOIN skus AS s ON s.id = ol.sku_id
       JOIN order_status_history AS h ON h.order_id = o.id
       JOIN customers AS c ON c.id = o.customer_id
       WHERE o.shopify_order_id = 9180001`,
    );
    const row = order.rows[0];
    assert.ok(row);
    assert.equal(row.order_no, "#9180");
    assert.equal(row.status, "placed");
    assert.equal(row.sale_amount, "4500.00");
    assert.equal(row.discount_amount, "500.00");
    assert.equal(row.payment_mode, "cod");
    assert.equal(row.cod_amount, "4500.00");
    assert.equal(row.cancel_pending, false);
    assert.equal(row.sku_code, "SEL-9180A");
    assert.equal(row.unit_cost_snapshot, "1650.00");
    assert.equal(row.change_source, "shopify");
    assert.equal(row.phone_norm, "03009180001");
    assert.equal(row.shopify_customer_id, "91801001");

    const again = await accept(restOrder(), "wh-9180-again", "orders/updated");
    assert.equal(again.body.action, "unchanged");
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM order_status_history AS h
         JOIN orders AS o ON o.id = h.order_id
         WHERE o.shopify_order_id = 9180001`,
      ),
      1,
    );
    const duplicate = await accept(restOrder(), "wh-9180-create");
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(await count(`SELECT count(*)::int AS n FROM orders WHERE shopify_order_id = 9180001`), 1);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });

  it("matches an alias and keeps an unmatched line for review", async () => {
    await ensureSku();
    await client.query(
      `INSERT INTO sku_aliases (sku_id, alias_text, alias_norm, source)
       SELECT id, 'sel 9180 a', normalize_sku_text('sel 9180 a'), 'shopify'
       FROM skus WHERE sku_code = 'SEL-9180A'`,
    );
    const alias = await accept(
      restOrder({
        id: 9180002,
        admin_graphql_api_id: "gid://shopify/Order/9180002",
        name: "#9182",
        line_items: [restLine({ id: 91802002, admin_graphql_api_id: "gid://shopify/LineItem/91802002", variant_id: null, sku: "sel 9180 a" })],
      }),
      "wh-alias",
    );
    assert.equal(alias.body.ok, true);
    assert.equal(
      await count(
        `SELECT count(*)::int AS n
         FROM order_lines AS ol
         JOIN orders AS o ON o.id = ol.order_id
         JOIN skus AS s ON s.id = ol.sku_id
         WHERE o.order_no = '#9182' AND s.sku_code = 'SEL-9180A'`,
      ),
      1,
    );

    const skusBefore = await count(`SELECT count(*)::int AS n FROM skus`);
    const unmatched = await accept(
      restOrder({
        id: 9180003,
        admin_graphql_api_id: "gid://shopify/Order/9180003",
        name: "#9183",
        customer: {
          id: 91801003,
          admin_graphql_api_id: "gid://shopify/Customer/91801003",
          first_name: "Sana",
          last_name: "Example",
          phone: "03009180003",
        },
        shipping_address: { name: "Sana Example", phone: "03009180003", city: "Multan", address1: "Shop 2" },
        line_items: [
          restLine({
            id: 91802003,
            admin_graphql_api_id: "gid://shopify/LineItem/91802003",
            variant_id: 91803999,
            sku: "SEL-9188Z",
            title: "Unknown print",
          }),
        ],
      }),
      "wh-unmatched",
    );
    assert.equal(unmatched.body.ok, true);
    assert.equal(await count(`SELECT count(*)::int AS n FROM skus`), skusBefore);
    const line = await client.query<{ sku_id: string | null; sku_text_raw: string; reason: string }>(
      `SELECT ol.sku_id::text AS sku_id, ol.sku_text_raw, q.reason::text AS reason
       FROM order_lines AS ol
       JOIN orders AS o ON o.id = ol.order_id
       JOIN sku_review_queue AS q ON q.raw_norm = normalize_sku_text(ol.sku_text_raw) AND q.source = 'shopify'
       WHERE o.order_no = '#9183'`,
    );
    assert.equal(line.rows[0]?.sku_id ?? null, null);
    assert.equal(line.rows[0]?.sku_text_raw, "SEL-9188Z");
    assert.equal(line.rows[0]?.reason, "not_in_sku_master");
  });

  it("sets Cancel Pending without a status change, and does not let fulfillment move the order", async () => {
    await ensureSku();
    const created = await accept(restOrder({ tags: "Cancel Pending (tag)" }), "wh-tag");
    assert.equal(created.body.action, "inserted");
    const orderId = await client.query<{ id: string; status: string; cancel_pending: boolean }>(
      `SELECT id::text AS id, status::text AS status, cancel_pending FROM orders WHERE order_no = '#9180'`,
    );
    const id = orderId.rows[0]?.id;
    assert.ok(id);
    assert.equal(orderId.rows[0]?.status, "placed");
    assert.equal(orderId.rows[0]?.cancel_pending, true);

    const cleared = await accept(restOrder({ tags: "" }), "wh-tag-off", "orders/updated");
    assert.equal(cleared.body.action, "updated");
    const afterTag = await client.query<{ status: string; cancel_pending: boolean }>(
      `SELECT status::text AS status, cancel_pending FROM orders WHERE id = $1::bigint`,
      [id],
    );
    assert.equal(afterTag.rows[0]?.status, "placed");
    assert.equal(afterTag.rows[0]?.cancel_pending, false);

    await accept(
      restOrder({ fulfillment_status: "fulfilled", financial_status: "paid" }),
      "wh-fulfilled",
      "orders/updated",
    );
    const fulfilled = await client.query<{ status: string; shopify_status_raw: string }>(
      `SELECT status::text AS status, shopify_status_raw FROM orders WHERE id = $1::bigint`,
      [id],
    );
    assert.equal(fulfilled.rows[0]?.status, "placed");
    assert.equal(fulfilled.rows[0]?.shopify_status_raw, "Fulfilled");

    await advance(id, "placed", "confirmed");
    await accept(
      restOrder({ cancelled_at: "2026-11-04T09:00:00+05:00", fulfillment_status: "fulfilled" }),
      "wh-cancel",
      "orders/cancelled",
    );
    const cancelled = await client.query<{ status: string; source_detail: string }>(
      `SELECT o.status::text AS status, h.source_detail
       FROM orders AS o
       JOIN order_status_history AS h ON h.order_id = o.id AND h.to_status = 'cancelled'
       WHERE o.id = $1::bigint`,
      [id],
    );
    assert.equal(cancelled.rows[0]?.status, "cancelled");
    assert.match(cancelled.rows[0]?.source_detail ?? "", /orders\/cancelled/);
    assert.equal(
      await count(`SELECT count(*)::int AS n FROM shopify_cancel_reviews WHERE order_id = $1::bigint`, [id]),
      0,
    );
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });

  it("does not overwrite dispatched, remitted, courier returned, cost, stock, or CN", async () => {
    await ensureSku();
    await accept(restOrder(), "wh-own-create");
    const found = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM orders WHERE shopify_order_id = 9180001`,
    );
    const id = found.rows[0]?.id;
    assert.ok(id);
    await advance(id, "placed", "confirmed");
    const shipmentId = await dispatchByHand(id);
    await client.query(
      `UPDATE orders
       SET payment_status = 'remitted',
           courier_returned_at = timestamptz '2026-11-08 12:00:00+05'
       WHERE id = $1::bigint`,
      [id],
    );
    const stockBefore = await count(`SELECT count(*)::int AS n FROM stock_movements`);
    const shipmentsBefore = await count(`SELECT count(*)::int AS n FROM shipments`);
    const syncBefore = await count(`SELECT count(*)::int AS n FROM shopify_inventory_sync`);

    const result = await accept(
      restOrder({
        cancelled_at: "2026-11-09T08:00:00+05:00",
        fulfillment_status: "fulfilled",
        financial_status: "paid",
        current_total_price: "4800.00",
        line_items: [restLine({ price: "5300.00", total_discount: "500.00" })],
      }),
      "wh-own-cancel",
      "orders/cancelled",
    );
    assert.equal(result.body.ok, true);

    const order = await client.query<{
      status: string;
      payment_status: string;
      courier_returned_at: Date;
      sale_amount: string;
      unit_cost_snapshot: string;
      shopify_status_raw: string;
    }>(
      `SELECT
         o.status::text AS status,
         o.payment_status::text AS payment_status,
         o.courier_returned_at,
         o.sale_amount::text AS sale_amount,
         ol.unit_cost_snapshot::text AS unit_cost_snapshot,
         o.shopify_status_raw
       FROM orders AS o
       JOIN order_lines AS ol ON ol.order_id = o.id AND ol.removed_at IS NULL
       WHERE o.id = $1::bigint`,
      [id],
    );
    const row = order.rows[0];
    assert.ok(row);
    assert.equal(row.status, "dispatched");
    assert.equal(row.payment_status, "remitted");
    assert.equal(row.courier_returned_at.toISOString(), "2026-11-08T07:00:00.000Z");
    assert.equal(row.sale_amount, "4800.00");
    assert.equal(row.unit_cost_snapshot, "1650.00");
    assert.equal(row.shopify_status_raw, "Cancelled");
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM order_status_history
         WHERE order_id = $1::bigint AND to_status = 'cancelled'`,
        [id],
      ),
      0,
    );
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM shopify_cancel_reviews
         WHERE order_id = $1::bigint AND status = 'open' AND kept_status = 'dispatched'`,
        [id],
      ),
      1,
    );
    assert.equal(await count(`SELECT count(*)::int AS n FROM stock_movements`), stockBefore);
    assert.equal(await count(`SELECT count(*)::int AS n FROM shipments`), shipmentsBefore);
    assert.equal(await count(`SELECT count(*)::int AS n FROM shopify_inventory_sync`), syncBefore);
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "picked_up");
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });

  it("stores a bad payload once and does not invent an order", async () => {
    const invalid = await acceptShopifyWebhook(client, {
      rawBody: "{",
      topic: "orders/create",
      webhookId: "wh-bad-json",
      shopDomain: SHOP,
    });
    assert.equal(invalid.httpStatus, 400);
    assert.equal(await count(`SELECT count(*)::int AS n FROM shopify_webhook_events WHERE webhook_id = 'wh-bad-json'`), 0);

    const body = restOrder();
    delete body.name;
    delete body.order_number;
    const poison = await accept(body, "wh-poison");
    assert.equal(poison.httpStatus, 200);
    assert.equal(poison.body.ok, false);
    const event = await client.query<{ process_error: string | null }>(
      `SELECT process_error FROM shopify_webhook_events WHERE webhook_id = 'wh-poison'`,
    );
    assert.ok(event.rows[0]?.process_error);
    assert.equal(await count(`SELECT count(*)::int AS n FROM orders WHERE shopify_order_id = 9180001`), 0);
  });

  it("polls two pages and a line-item page without sending a mutation", async () => {
    await ensureSku();
    const calls: { url: string; body: { query: string; operationName: string; variables: Record<string, unknown> }; token: string }[] = [];
    const pages = [
      {
        data: {
          orders: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
            nodes: [
              gqlOrder({
                id: "gid://shopify/Order/9181001",
                name: "#9181",
                phone: "03009181001",
                customerId: "91811001",
                lineId: "91812001",
                variantId: "91803001",
                sku: "SEL-9180A",
                linePage: true,
              }),
            ],
          },
        },
      },
      {
        data: {
          order: {
            lineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [gqlLine({ lineId: "91812009", sku: "SEL-9188Z", variantId: null })],
            },
          },
        },
      },
      {
        data: {
          orders: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              gqlOrder({
                id: "gid://shopify/Order/9181002",
                name: "#9184",
                phone: "03009181002",
                customerId: "91811002",
                lineId: "91812002",
                variantId: null,
                sku: "NOT-A-SKU",
                linePage: false,
              }),
            ],
          },
        },
      },
    ];
    const fetchImpl: ShopifyFetch = async (url, init) => {
      const body = JSON.parse(init.body) as {
        query: string;
        operationName: string;
        variables: Record<string, unknown>;
      };
      calls.push({ url, body, token: init.headers["X-Shopify-Access-Token"] ?? "" });
      const payload = pages[calls.length - 1] ?? { data: { orders: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      return { ok: true, status: 200, json: async () => payload };
    };

    const skusBefore = await count(`SELECT count(*)::int AS n FROM skus`);
    const result = await runShopifyOrderPoll(client, {
      since: parseShopifySince("2026-11-01") ?? new Date(),
      storeDomain: SHOP,
      token: "fixture-admin-token",
      fetch: fetchImpl,
      isolate: false,
    });

    assert.equal(result.status, "finished");
    assert.equal(result.ordersRead, 2);
    assert.equal(result.pagesRead, 2);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.url, `https://${SHOP}/admin/api/2026-10/graphql.json`);
    assert.equal(calls[0]?.token, "fixture-admin-token");
    assert.equal(calls[0]?.body.operationName, "OrdersUpdatedSince");
    assert.match(String(calls[0]?.body.variables.search), /updated_at:>=/);
    assert.equal(calls[1]?.body.operationName, "OrderLineItems");
    assert.equal(calls[1]?.body.variables.cursor, "line-cursor");
    assert.equal(calls[2]?.body.variables.cursor, "cursor-1");
    for (const call of calls) assert.doesNotMatch(call.body.query, /\bmutation\b/i);

    const matched = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM order_lines AS ol
       JOIN orders AS o ON o.id = ol.order_id
       WHERE o.order_no = '#9181' AND ol.sku_id IS NOT NULL AND ol.removed_at IS NULL`,
    );
    assert.equal(matched.rows[0]?.n, 1);
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM order_lines AS ol
         JOIN orders AS o ON o.id = ol.order_id
         WHERE o.order_no = '#9181'`,
      ),
      2,
    );
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM order_lines AS ol
         JOIN orders AS o ON o.id = ol.order_id
         WHERE o.order_no = '#9184' AND ol.sku_id IS NULL`,
      ),
      1,
    );
    assert.equal(await count(`SELECT count(*)::int AS n FROM skus`), skusBefore);
    assert.ok((result.linesUnmatched ?? 0) >= 2);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });

  it("opens one cancel review after dispatch and resolves it without changing status", async () => {
    await ensureSku();
    await accept(restOrder(), "wh-review-create");
    const found = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM orders WHERE shopify_order_id = 9180001`,
    );
    const id = found.rows[0]?.id;
    assert.ok(id);
    await advance(id, "placed", "confirmed");
    await dispatchByHand(id);
    await accept(
      restOrder({ cancelled_at: "2026-11-09T08:00:00+05:00" }),
      "wh-review-cancel",
      "orders/cancelled",
    );
    await accept(
      restOrder({ cancelled_at: "2026-11-09T08:00:00+05:00" }),
      "wh-review-cancel-again",
      "orders/cancelled",
    );
    const open = await client.query<{ id: string; status: string }>(
      `SELECT r.id::text AS id, o.status::text AS status
       FROM shopify_cancel_reviews AS r
       JOIN orders AS o ON o.id = r.order_id
       WHERE r.order_id = $1::bigint AND r.status = 'open'`,
      [id],
    );
    assert.equal(open.rows.length, 1);
    assert.equal(open.rows[0]?.status, "dispatched");
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    const reviewId = open.rows[0]?.id;
    assert.ok(reviewId);
    const resolved = await resolveShopifyCancelReview(client, { reviewId, actorId });
    assert.equal(resolved.orderNo, "#9180");
    const after = await client.query<{ status: string; review: string; reason: string }>(
      `SELECT o.status::text AS status, r.status AS review, a.reason
       FROM orders AS o
       JOIN shopify_cancel_reviews AS r ON r.order_id = o.id
       JOIN audit_log AS a ON a.table_name = 'orders' AND a.row_id = o.id AND a.changed_by = $2::bigint
       WHERE o.id = $1::bigint`,
      [id, actorId],
    );
    assert.equal(after.rows[0]?.status, "dispatched");
    assert.equal(after.rows[0]?.review, "resolved");
    assert.equal(after.rows[0]?.reason, "shopify cancel review resolved");
    await accept(
      restOrder({ cancelled_at: "2026-11-09T08:00:00+05:00" }),
      "wh-review-cancel-third",
      "orders/cancelled",
    );
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM shopify_cancel_reviews WHERE order_id = $1::bigint AND status = 'open'`,
        [id],
      ),
      0,
    );
    await assert.rejects(
      () => resolveShopifyCancelReview(client, { reviewId, actorId }),
      (error: unknown) => error instanceof ShopifyMapError && /not open/.test(error.message),
    );

    const deliveredOrder = restOrder({
      id: 9182001,
      admin_graphql_api_id: "gid://shopify/Order/9182001",
      name: "#9185",
      phone: "03009182001",
      customer: {
        id: 91821001,
        admin_graphql_api_id: "gid://shopify/Customer/91821001",
        first_name: "Hira",
        last_name: "Example",
        phone: "03009182001",
      },
      shipping_address: { name: "Hira Example", phone: "03009182001", city: "Lahore", address1: "1 Example" },
      line_items: [restLine({ id: 91822001, admin_graphql_api_id: "gid://shopify/LineItem/91822001" })],
    });
    const deliveredCreate = await accept(deliveredOrder, "wh-delivered-create");
    assert.equal(deliveredCreate.body.ok, true);
    const deliveredId = (
      await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9185'`)
    ).rows[0]?.id;
    assert.ok(deliveredId);
    await advance(deliveredId, "placed", "confirmed");
    await dispatchByHand(deliveredId);
    await advance(deliveredId, "dispatched", "delivered");
    const deliveredCancel = await accept(
      { ...deliveredOrder, cancelled_at: "2026-11-10T08:00:00+05:00" },
      "wh-delivered-cancel",
      "orders/cancelled",
    );
    assert.equal(deliveredCancel.body.ok, true);
    const delivered = await client.query<{ status: string; kept: string }>(
      `SELECT o.status::text AS status, r.kept_status::text AS kept
       FROM orders AS o
       JOIN shopify_cancel_reviews AS r ON r.order_id = o.id
       WHERE o.id = $1::bigint`,
      [deliveredId],
    );
    assert.equal(delivered.rows[0]?.status, "delivered");
    assert.equal(delivered.rows[0]?.kept, "delivered");

    const returnedOrder = restOrder({
      id: 9182002,
      admin_graphql_api_id: "gid://shopify/Order/9182002",
      name: "#9186",
      phone: "03009182002",
      customer: {
        id: 91821002,
        admin_graphql_api_id: "gid://shopify/Customer/91821002",
        first_name: "Sana",
        last_name: "Example",
        phone: "03009182002",
      },
      shipping_address: { name: "Sana Example", phone: "03009182002", city: "Multan", address1: "2 Example" },
      line_items: [restLine({ id: 91822002, admin_graphql_api_id: "gid://shopify/LineItem/91822002" })],
    });
    const returnedCreate = await accept(returnedOrder, "wh-returned-create");
    assert.equal(returnedCreate.body.ok, true);
    const returnedId = (
      await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9186'`)
    ).rows[0]?.id;
    assert.ok(returnedId);
    await advance(returnedId, "placed", "confirmed");
    await dispatchByHand(returnedId);
    await advance(returnedId, "dispatched", "returned");
    const returnedCancel = await accept(
      { ...returnedOrder, cancelled_at: "2026-11-11T08:00:00+05:00" },
      "wh-returned-cancel",
      "orders/cancelled",
    );
    assert.equal(returnedCancel.body.ok, true);
    const returned = await client.query<{ status: string; kept: string }>(
      `SELECT o.status::text AS status, r.kept_status::text AS kept
       FROM orders AS o
       JOIN shopify_cancel_reviews AS r ON r.order_id = o.id
       WHERE o.id = $1::bigint`,
      [returnedId],
    );
    assert.equal(returned.rows[0]?.status, "returned");
    assert.equal(returned.rows[0]?.kept, "returned");
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });
});

function gqlLine(input: { lineId: string; sku: string; variantId: string | null }): Record<string, unknown> {
  return {
    id: `gid://shopify/LineItem/${input.lineId}`,
    title: "EXAMPLE suit",
    sku: input.sku,
    quantity: 1,
    currentQuantity: 1,
    originalUnitPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
    totalDiscountSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
    variant: input.variantId ? { id: `gid://shopify/ProductVariant/${input.variantId}`, sku: input.sku } : null,
  };
}

function gqlOrder(input: {
  id: string;
  name: string;
  phone: string;
  customerId: string;
  lineId: string;
  variantId: string | null;
  sku: string;
  linePage: boolean;
}): Record<string, unknown> {
  const orderId = input.id.replace("gid://shopify/Order/", "");
  return {
    id: input.id,
    name: input.name,
    createdAt: "2026-11-03T10:00:00Z",
    updatedAt: "2026-11-03T11:00:00Z",
    cancelledAt: null,
    displayFinancialStatus: "PENDING",
    displayFulfillmentStatus: "UNFULFILLED",
    tags: [],
    note: "EXAMPLE: graphql fixture",
    phone: input.phone,
    currencyCode: "PKR",
    paymentGatewayNames: ["Cash on Delivery (COD)"],
    currentTotalPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
    totalPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
    currentTotalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
    totalOutstandingSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
    customer: {
      id: `gid://shopify/Customer/${input.customerId}`,
      displayName: "Example Buyer",
      phone: input.phone,
    },
    shippingAddress: {
      name: "Example Buyer",
      phone: input.phone,
      city: "Karachi",
      address1: "4 Example Lane",
      address2: null,
    },
    lineItems: {
      pageInfo: { hasNextPage: input.linePage, endCursor: input.linePage ? "line-cursor" : null },
      nodes: [gqlLine({ lineId: input.lineId, sku: input.sku, variantId: input.variantId })],
    },
    legacyResourceId: orderId,
  };
}
