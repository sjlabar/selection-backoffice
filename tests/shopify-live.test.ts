import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  getShopifyAccessToken,
  resetShopifyTokenCache,
  shopifyCredentialStatus,
} from "../src/lib/shopify-auth";
import { checkShopifyConnection, formatShopifyConnectionReport, SHOP_CONNECTION_CHECK } from "../src/lib/shopify-connection";
import {
  LINE_PAGE_SIZE,
  ORDER_LINE_ITEMS,
  ORDER_PAGE_SIZE,
  ORDERS_UPDATED_SINCE,
  postShopifyGraphql,
  runShopifyOrderPoll,
  shopifyOrderSearch,
  type ShopifyFetch,
} from "../src/lib/shopify-graphql";
import {
  incrementalShopifySince,
  isShopifyLiveBusy,
  isShopifyLiveSkip,
  readShopifyCutover,
  runLiveShopifyOrderPoll,
  setShopifyCutover,
  shopifyCronSecretMatches,
} from "../src/lib/shopify-live";
import { acceptShopifyWebhook } from "../src/lib/shopify-order";
import { PRODUCT_PAGE_SIZE, PRODUCTS_CATALOG, VARIANT_PAGE_SIZE } from "../src/lib/shopify-products";
import { mapGraphqlOrder } from "../src/lib/shopify-map";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;
const SHOP = "example-selection.myshopify.com";

describe("shopify client credentials", () => {
  afterEach(() => {
    resetShopifyTokenCache();
  });

  it("prefers client credentials, caches the token, and renews before expiry", async () => {
    const calls: string[] = [];
    let issued = 0;
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
      calls.push(url);
      assert.match(url, /\/admin\/oauth\/access_token$/);
      assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
      assert.match(init.body, /grant_type=client_credentials/);
      assert.doesNotMatch(init.body, /scope=/);
      issued += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: `token-${issued}`,
          scope: "read_orders,read_products,read_customers,read_inventory",
          expires_in: 86399,
        }),
      };
    };
    let now = 1_000_000;
    const env = {
      SHOPIFY_STORE_DOMAIN: SHOP,
      SHOPIFY_CLIENT_ID: "fixture-client-id",
      SHOPIFY_CLIENT_SECRET: "fixture-client-secret",
      SHOPIFY_ADMIN_TOKEN: "fixture-admin-token",
    };
    const first = await getShopifyAccessToken({ fetch: fetchImpl, env, now: () => now });
    const second = await getShopifyAccessToken({ fetch: fetchImpl, env, now: () => now });
    assert.equal(first.token, "token-1");
    assert.equal(second.token, "token-1");
    assert.equal(first.source, "client_credentials");
    assert.equal(calls.length, 1);
    now += 86_399_000 - 30_000;
    const renewed = await getShopifyAccessToken({ fetch: fetchImpl, env, now: () => now });
    assert.equal(renewed.token, "token-2");
    assert.equal(calls.length, 2);
  });

  it("falls back to SHOPIFY_ADMIN_TOKEN and never puts the secret in the error", async () => {
    const env = {
      SHOPIFY_STORE_DOMAIN: SHOP,
      SHOPIFY_ADMIN_TOKEN: "fixture-admin-token",
    };
    const access = await getShopifyAccessToken({
      fetch: async () => {
        throw new Error("token endpoint should not run");
      },
      env,
    });
    assert.equal(access.source, "admin_token");
    assert.equal(access.token, "fixture-admin-token");
    const status = shopifyCredentialStatus({ SHOPIFY_STORE_DOMAIN: SHOP });
    assert.equal(status.ready, false);
    await assert.rejects(
      () =>
        getShopifyAccessToken({
          fetch: async () => ({
            ok: false,
            status: 401,
            json: async () => ({ error: "invalid_client", client_secret: "fixture-client-secret" }),
          }),
          env: {
            SHOPIFY_STORE_DOMAIN: SHOP,
            SHOPIFY_CLIENT_ID: "fixture-client-id",
            SHOPIFY_CLIENT_SECRET: "fixture-client-secret",
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /fixture-client-secret/);
        assert.doesNotMatch(error.message, /fixture-client-id/);
        return true;
      },
    );
  });
});

describe("shopify graphql cost and throttle", () => {
  it("keeps nested order and product pages small enough for the 1000-point cap", () => {
    assert.equal(ORDER_PAGE_SIZE, 10);
    assert.equal(LINE_PAGE_SIZE, 20);
    assert.equal(PRODUCT_PAGE_SIZE, 10);
    assert.equal(VARIANT_PAGE_SIZE, 20);
    assert.match(ORDERS_UPDATED_SINCE, /orders\(first: 10,/);
    assert.match(ORDERS_UPDATED_SINCE, /lineItems\(first: 20\)/);
    assert.match(ORDER_LINE_ITEMS, /lineItems\(first: 20,/);
    assert.match(PRODUCTS_CATALOG, /products\(first: 10,/);
    assert.match(PRODUCTS_CATALOG, /variants\(first: 20\)/);
    assert.doesNotMatch(ORDERS_UPDATED_SINCE, /first: 50/);
    assert.doesNotMatch(ORDERS_UPDATED_SINCE, /first: 100/);
    assert.match(ORDERS_UPDATED_SINCE, /defaultPhoneNumber/);
    assert.doesNotMatch(ORDERS_UPDATED_SINCE, /customer \{[^}]*\bphone\b/);
    assert.doesNotMatch(SHOP_CONNECTION_CHECK, /\bmutation\b/i);
  });

  it("retries a throttled query and then succeeds", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: ShopifyFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: (name: string) => (name === "retry-after" ? "1" : null) },
          json: async () => ({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: { shop: { name: "Example" } } }) };
    };
    const body = await postShopifyGraphql({
      storeDomain: SHOP,
      token: "fixture-admin-token",
      document: ORDERS_UPDATED_SINCE,
      operationName: "OrdersUpdatedSince",
      variables: { cursor: null, search: "updated_at:>='2026-11-01'" },
      fetch: fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [1000]);
    assert.ok(body);
  });

  it("maps the 2026-10 customer phone field and reports connection flags without personal data", async () => {
    const mapped = mapGraphqlOrder({
      id: "gid://shopify/Order/9183001",
      name: "#9187",
      createdAt: "2026-11-03T10:00:00Z",
      displayFinancialStatus: "PENDING",
      displayFulfillmentStatus: "UNFULFILLED",
      tags: [],
      currencyCode: "PKR",
      paymentGatewayNames: ["Cash on Delivery (COD)"],
      currentTotalPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
      currentTotalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
      customer: {
        id: "gid://shopify/Customer/91831001",
        displayName: "Example Buyer",
        defaultPhoneNumber: { phoneNumber: "03009183001" },
      },
      shippingAddress: { name: "Example Buyer", phone: "03009183001", city: "Karachi", address1: "4 Example Lane" },
      lineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "gid://shopify/LineItem/91832001",
            title: "EXAMPLE suit",
            sku: "SEL-9180A",
            quantity: 1,
            currentQuantity: 1,
            originalUnitPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
            totalDiscountSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
            variant: null,
          },
        ],
      },
    });
    assert.equal(mapped.customer.phone, "03009183001");

    const fetchImpl: ShopifyFetch = async (_url, init) => {
      const body = JSON.parse(init.body) as { operationName: string };
      assert.equal(body.operationName, "ShopConnectionCheck");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            currentAppInstallation: {
              accessScopes: [
                { handle: "read_orders" },
                { handle: "read_products" },
                { handle: "read_customers" },
                { handle: "read_inventory" },
              ],
            },
            shop: { myshopifyDomain: SHOP },
            orders: {
              nodes: [
                {
                  id: "gid://shopify/Order/1",
                  customer: { displayName: "Secret Name", defaultPhoneNumber: { phoneNumber: "03001112222" } },
                  shippingAddress: { name: "Secret Name", phone: "03001112222", city: "Lahore", address1: "Hidden Street" },
                },
              ],
            },
          },
        }),
      };
    };
    const report = await checkShopifyConnection({
      storeDomain: SHOP,
      token: "fixture-admin-token",
      fetch: fetchImpl,
    });
    const text = formatShopifyConnectionReport(report);
    assert.equal(report.ok, true);
    assert.equal(report.customerNameReturned, true);
    assert.equal(report.customerPhoneReturned, true);
    assert.equal(report.shippingAddressReturned, true);
    assert.doesNotMatch(text, /Secret Name/);
    assert.doesNotMatch(text, /03001112222/);
    assert.doesNotMatch(text, /Hidden Street/);
    assert.match(text, /read_orders/);
  });
});

describe("shopify live cutover", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-live-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
    resetShopifyTokenCache();
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  it("does nothing automatic until cutover is set, then resumes with overlap", async () => {
    await client.query(`UPDATE app_settings SET value = '' WHERE key = 'shopify_order_cutover_at'`);
    const skipped = await runLiveShopifyOrderPoll(client, {
      trigger: "cron",
      storeDomain: SHOP,
      fetch: async () => {
        throw new Error("Shopify should not be called before cutover");
      },
      isolate: false,
    });
    assert.equal(isShopifyLiveSkip(skipped), true);
    assert.equal(await readShopifyCutover(client), null);

    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    const cutover = await setShopifyCutover(client, { value: "2026-12-01", actorId });
    assert.equal(cutover.toISOString(), "2026-11-30T19:00:00.000Z");

    await client.query(
      `INSERT INTO shopify_sync_runs (kind, since_at, status, latest_updated_at, finished_at)
       VALUES ('poll', $1::timestamptz, 'finished', timestamptz '2026-12-02 12:00:00+05', now())`,
      [cutover.toISOString()],
    );
    const since = await incrementalShopifySince(client, cutover);
    assert.equal(since.toISOString(), "2026-12-02T06:30:00.000Z");
    const search = shopifyOrderSearch(since);
    assert.match(search, /updated_at:>=/);
    assert.doesNotMatch(search, /created_at:/);
  });

  it("does not rewrite a delivered imported order, and one bad order does not block the next", async () => {
    await client.query(
      `INSERT INTO orders (
         order_no, channel, ship_name, ship_phone, ship_city, ship_address,
         order_date, status, sale_amount, discount_amount, advance_received,
         payment_mode, payment_status, notes
       ) VALUES (
         '#9190', 'shopify', 'Imported Buyer', '03009190001', 'Lahore', '1 Sheet Street',
         DATE '2026-11-04', 'delivered', 4100.00, 0, 0,
         'cod', 'pending', 'EXAMPLE: imported history'
       )`,
    );
    const imported = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9190'`);
    const orderId = imported.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
       VALUES ($1::bigint, NULL, 'delivered', 'import', 'EXAMPLE: sheet')`,
      [orderId],
    );
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot)
       VALUES ($1::bigint, 1, 'SEL-9190A', 'Sheet suit', 1, 4100.00, 0, 1500.00)`,
      [orderId],
    );

    const delivered = await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({
        id: 9190001,
        admin_graphql_api_id: "gid://shopify/Order/9190001",
        name: "#9190",
        created_at: "2026-11-04T10:00:00+05:00",
        updated_at: "2026-12-02T10:00:00+05:00",
        cancelled_at: null,
        currency: "PKR",
        financial_status: "paid",
        fulfillment_status: "fulfilled",
        tags: "",
        current_total_price: "9999.00",
        current_total_discounts: "100.00",
        total_outstanding: "0.00",
        payment_gateway_names: ["Cash on Delivery (COD)"],
        phone: "03009190001",
        customer: { id: 91901001, first_name: "Changed", last_name: "Name", phone: "03009190001" },
        shipping_address: { name: "Changed Name", phone: "03009190001", city: "Karachi", address1: "9 Other" },
        line_items: [
          {
            id: 91902001,
            admin_graphql_api_id: "gid://shopify/LineItem/91902001",
            title: "Shopify suit",
            quantity: 2,
            current_quantity: 2,
            sku: "SEL-9190B",
            price: "4999.50",
            total_discount: "0.00",
          },
        ],
      }),
      topic: "orders/updated",
      webhookId: "wh-9190-import",
      shopDomain: SHOP,
    });
    assert.equal(delivered.body.ok, true);
    const frozen = await client.query<{
      sale_amount: string;
      status: string;
      shopify_order_id: string;
      lines: number;
      snapshot: string;
      sku_text_raw: string;
    }>(
      `SELECT o.sale_amount::text AS sale_amount, o.status::text AS status, o.shopify_order_id::text AS shopify_order_id,
              (SELECT count(*)::int FROM order_lines WHERE order_id = o.id) AS lines,
              ol.unit_cost_snapshot::text AS snapshot, ol.sku_text_raw
       FROM orders AS o
       JOIN order_lines AS ol ON ol.order_id = o.id
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.equal(frozen.rows[0]?.sale_amount, "4100.00");
    assert.equal(frozen.rows[0]?.status, "delivered");
    assert.equal(frozen.rows[0]?.shopify_order_id, "9190001");
    assert.equal(frozen.rows[0]?.lines, 1);
    assert.equal(frozen.rows[0]?.snapshot, "1500.00");
    assert.equal(frozen.rows[0]?.sku_text_raw, "SEL-9190A");

    const pages = [
      {
        data: {
          orders: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { id: "not-an-order", name: "#9199" },
              {
                id: "gid://shopify/Order/9191001",
                name: "#9191",
                createdAt: "2026-12-02T10:00:00Z",
                updatedAt: "2026-12-02T11:00:00Z",
                cancelledAt: null,
                displayFinancialStatus: "PENDING",
                displayFulfillmentStatus: "UNFULFILLED",
                tags: [],
                currencyCode: "PKR",
                paymentGatewayNames: ["Cash on Delivery (COD)"],
                currentTotalPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
                totalPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
                currentTotalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
                totalOutstandingSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
                customer: { id: "gid://shopify/Customer/91911001", displayName: "Live Buyer" },
                shippingAddress: { name: "Live Buyer", phone: "03009191001", city: "Karachi", address1: "4 Example Lane" },
                lineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "gid://shopify/LineItem/91912001",
                      title: "EXAMPLE suit",
                      sku: "SEL-9191A",
                      quantity: 1,
                      currentQuantity: 1,
                      originalUnitPriceSet: { shopMoney: { amount: "3200.00", currencyCode: "PKR" } },
                      totalDiscountSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
                      variant: null,
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    ];
    let page = 0;
    const result = await runShopifyOrderPoll(client, {
      since: new Date("2026-12-01T00:00:00Z"),
      storeDomain: SHOP,
      token: "fixture-admin-token",
      isolate: false,
      fetch: async () => {
        const payload = pages[page] ?? pages[0];
        page += 1;
        return { ok: true, status: 200, json: async () => payload };
      },
    });
    assert.equal(result.ordersRead, 2);
    assert.equal(result.ordersError, 1);
    assert.equal(result.ordersUpserted, 1);
    const live = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE order_no = '#9191'`);
    assert.equal(live.rows[0]?.n, 1);
    const skipped = await client.query<{ order_no: string | null; reason: string }>(
      `SELECT order_no, reason FROM shopify_sync_order_errors WHERE run_id = $1::bigint`,
      [result.runId],
    );
    assert.equal(skipped.rows.length, 1);
    assert.equal(skipped.rows[0]?.order_no, "#9199");
    assert.match(skipped.rows[0]?.reason ?? "", /order id is missing|not an object|missing/i);
  });

  it("does not insert a pre-cutover order, but updates one that is already stored", async () => {
    const cutover = new Date("2026-11-30T19:00:00.000Z");
    await client.query(
      `INSERT INTO orders (
         order_no, channel, ship_name, ship_phone, ship_city, ship_address,
         order_date, status, sale_amount, discount_amount, advance_received,
         payment_mode, payment_status, notes
       ) VALUES (
         '#9192', 'shopify', 'Open Buyer', '03009192001', 'Lahore', '2 Sheet Street',
         DATE '2026-11-20', 'confirmed', 2500.00, 0, 0,
         'cod', 'pending', 'EXAMPLE: imported open'
       )`,
    );
    const stored = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9192'`);
    const orderId = stored.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
       VALUES ($1::bigint, NULL, 'confirmed', 'import', 'EXAMPLE: sheet')`,
      [orderId],
    );
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot)
       VALUES ($1::bigint, 1, 'SEL-9192A', 'Open suit', 1, 2500.00, 0, 900.00)`,
      [orderId],
    );

    const pages = [
      {
        data: {
          orders: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              gqlLiveOrder({
                id: "9192001",
                name: "#9192",
                createdAt: "2026-11-20T10:00:00Z",
                tags: ["Cancel Pending"],
                cancelledAt: null,
                sale: "2500.00",
                sku: "SEL-9192A",
                lineId: "91922001",
              }),
              gqlLiveOrder({
                id: "9193001",
                name: "#9193",
                createdAt: "2026-11-21T10:00:00Z",
                tags: [],
                cancelledAt: null,
                sale: "1800.00",
                sku: "SEL-9193A",
                lineId: "91932001",
              }),
            ],
          },
        },
      },
    ];
    const result = await runShopifyOrderPoll(client, {
      since: cutover,
      cutover,
      storeDomain: SHOP,
      token: "fixture-admin-token",
      isolate: false,
      fetch: async () => ({ ok: true, status: 200, json: async () => pages[0] }),
    });
    assert.equal(result.status, "finished");
    const updated = await client.query<{ status: string; cancel_pending: boolean; lines: number; snapshot: string }>(
      `SELECT o.status::text AS status, o.cancel_pending,
              (SELECT count(*)::int FROM order_lines WHERE order_id = o.id AND removed_at IS NULL) AS lines,
              ol.unit_cost_snapshot::text AS snapshot
       FROM orders AS o
       JOIN order_lines AS ol ON ol.order_id = o.id
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.equal(updated.rows[0]?.status, "confirmed");
    assert.equal(updated.rows[0]?.cancel_pending, true);
    assert.equal(updated.rows[0]?.lines, 1);
    assert.equal(updated.rows[0]?.snapshot, "900.00");
    assert.equal(
      (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE order_no = '#9193'`)).rows[0]?.n,
      0,
    );
  });

  it("keeps a booked imported order confirmed and does not rewrite its lines", async () => {
    await client.query(
      `INSERT INTO orders (
         order_no, channel, ship_name, ship_phone, ship_city, ship_address,
         order_date, status, sale_amount, discount_amount, advance_received,
         payment_mode, payment_status, notes
       ) VALUES (
         '#9194', 'shopify', 'Booked Buyer', '03009194001', 'Lahore', '3 Sheet Street',
         DATE '2026-11-22', 'confirmed', 3100.00, 0, 0,
         'cod', 'pending', 'EXAMPLE: imported booked'
       )`,
    );
    const stored = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9194'`);
    const orderId = stored.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
       VALUES ($1::bigint, NULL, 'confirmed', 'import', 'EXAMPLE: sheet')`,
      [orderId],
    );
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot)
       VALUES ($1::bigint, 1, 'SEL-9194A', 'Booked suit', 1, 3100.00, 0, 1100.00)`,
      [orderId],
    );
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    await client.query(
      `SELECT book_shipment(
         ARRAY[$1::bigint], 'hand_delivered'::delivery_method, NULL, NULL, NULL, false,
         'EXAMPLE: booked before cutover', $2::bigint
       )`,
      [orderId, actorId],
    );

    const accepted = await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({
        id: 9194001,
        admin_graphql_api_id: "gid://shopify/Order/9194001",
        name: "#9194",
        created_at: "2026-11-22T10:00:00+05:00",
        updated_at: "2026-12-02T10:00:00+05:00",
        cancelled_at: null,
        currency: "PKR",
        financial_status: "paid",
        fulfillment_status: null,
        tags: "Cancel Pending",
        current_total_price: "9999.00",
        current_total_discounts: "0.00",
        total_outstanding: "0.00",
        payment_gateway_names: ["Cash on Delivery (COD)"],
        phone: "03009194001",
        customer: { id: 91941001, first_name: "Booked", last_name: "Buyer", phone: "03009194001" },
        shipping_address: { name: "Booked Buyer", phone: "03009194001", city: "Lahore", address1: "3 Sheet Street" },
        line_items: [
          {
            id: 91942001,
            admin_graphql_api_id: "gid://shopify/LineItem/91942001",
            title: "Changed suit",
            quantity: 3,
            current_quantity: 3,
            sku: "SEL-9194B",
            price: "3333.00",
            total_discount: "0.00",
          },
        ],
      }),
      topic: "orders/updated",
      webhookId: "wh-9194-booked",
      shopDomain: SHOP,
    });
    assert.equal(accepted.body.ok, true);
    const after = await client.query<{
      status: string;
      sale_amount: string;
      cancel_pending: boolean;
      lines: number;
      qty: number;
      snapshot: string;
      sku_text_raw: string;
    }>(
      `SELECT o.status::text AS status, o.sale_amount::text AS sale_amount, o.cancel_pending,
              (SELECT count(*)::int FROM order_lines WHERE order_id = o.id AND removed_at IS NULL) AS lines,
              ol.qty, ol.unit_cost_snapshot::text AS snapshot, ol.sku_text_raw
       FROM orders AS o
       JOIN order_lines AS ol ON ol.order_id = o.id
       WHERE o.id = $1::bigint`,
      [orderId],
    );
    assert.equal(after.rows[0]?.status, "confirmed");
    assert.equal(after.rows[0]?.sale_amount, "3100.00");
    assert.equal(after.rows[0]?.cancel_pending, true);
    assert.equal(after.rows[0]?.lines, 1);
    assert.equal(after.rows[0]?.qty, 1);
    assert.equal(after.rows[0]?.snapshot, "1100.00");
    assert.equal(after.rows[0]?.sku_text_raw, "SEL-9194A");
  });

  it("rejects a second overlapping order poll", async () => {
    const other = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-lock-test" });
    await other.connect();
    try {
      const locked = await other.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(861234030) AS locked`);
      assert.equal(locked.rows[0]?.locked, true);
      await setShopifyCutover(client, {
        value: "2026-12-01",
        actorId: (
          await client.query<{ id: string }>(
            `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
          )
        ).rows[0]?.id as string,
      });
      const busy = await runLiveShopifyOrderPoll(client, {
        trigger: "manual",
        storeDomain: SHOP,
        isolate: false,
        fetch: async () => {
          throw new Error("locked poll should not call Shopify");
        },
      });
      assert.equal(isShopifyLiveBusy(busy), true);
    } finally {
      await other.query(`SELECT pg_advisory_unlock(861234030)`);
      await other.end();
    }
  });

  it("accepts the cron secret and rejects a wrong one", () => {
    assert.equal(shopifyCronSecretMatches("fixture-cron-secret", "fixture-cron-secret"), true);
    assert.equal(shopifyCronSecretMatches("wrong-secret-value", "fixture-cron-secret"), false);
    assert.equal(shopifyCronSecretMatches(null, "fixture-cron-secret"), false);
  });
});

function gqlLiveOrder(input: {
  id: string;
  name: string;
  createdAt: string;
  tags: string[];
  cancelledAt: string | null;
  sale: string;
  sku: string;
  lineId: string;
}): Record<string, unknown> {
  return {
    id: `gid://shopify/Order/${input.id}`,
    name: input.name,
    createdAt: input.createdAt,
    updatedAt: "2026-12-02T11:00:00Z",
    cancelledAt: input.cancelledAt,
    displayFinancialStatus: "PENDING",
    displayFulfillmentStatus: "UNFULFILLED",
    tags: input.tags,
    currencyCode: "PKR",
    paymentGatewayNames: ["Cash on Delivery (COD)"],
    currentTotalPriceSet: { shopMoney: { amount: input.sale, currencyCode: "PKR" } },
    totalPriceSet: { shopMoney: { amount: input.sale, currencyCode: "PKR" } },
    currentTotalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
    totalOutstandingSet: { shopMoney: { amount: input.sale, currencyCode: "PKR" } },
    customer: { id: `gid://shopify/Customer/${input.id}1`, displayName: "Live Buyer" },
    shippingAddress: { name: "Live Buyer", phone: "03009192001", city: "Lahore", address1: "2 Sheet Street" },
    lineItems: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: `gid://shopify/LineItem/${input.lineId}`,
          title: "Open suit",
          sku: input.sku,
          quantity: 1,
          currentQuantity: 1,
          originalUnitPriceSet: { shopMoney: { amount: input.sale, currencyCode: "PKR" } },
          totalDiscountSet: { shopMoney: { amount: "0.00", currencyCode: "PKR" } },
          variant: null,
        },
      ],
    },
  };
}
