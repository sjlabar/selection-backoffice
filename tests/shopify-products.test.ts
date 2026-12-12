import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { acceptShopifyWebhook } from "../src/lib/shopify-order";
import { postShopifyGraphql, type ShopifyFetch } from "../src/lib/shopify-graphql";
import {
  mapShopifyOrderLine,
  mapShopifyVariantReview,
  ShopifyMapError,
} from "../src/lib/shopify-mapping";
import {
  PRODUCT_VARIANTS,
  PRODUCTS_CATALOG,
  mapGraphqlProduct,
  parseShopifyProductSyncArgs,
  runShopifyProductPoll,
} from "../src/lib/shopify-products";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;
const SHOP = "example-selection.myshopify.com";

describe("shopify product sync request", () => {
  it("reads the catalogue and refuses a mutation before fetch", async () => {
    assert.deepEqual(parseShopifyProductSyncArgs([]), { ok: true });
    assert.equal(parseShopifyProductSyncArgs(["--help"]).ok, false);
    assert.equal(parseShopifyProductSyncArgs(["--since=2026-11-01"]).ok, false);
    const mapped = mapGraphqlProduct({
      id: "gid://shopify/Product/92801001",
      title: "EXAMPLE chiffon",
      variants: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: "gid://shopify/ProductVariant/92802001",
            title: "Blue",
            sku: "SEL-9280A",
            inventoryItem: { id: "gid://shopify/InventoryItem/92803001" },
          },
        ],
      },
    });
    assert.equal(mapped.shopifyProductId, "92801001");
    assert.equal(mapped.variants[0]?.shopifyVariantId, "92802001");
    assert.equal(mapped.variants[0]?.shopifyInventoryItemId, "92803001");
    assert.equal(mapped.variants[0]?.skuText, "SEL-9280A");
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
          document: "mutation ProductsCatalog { productCreate(input: {}) { product { id } } }",
          operationName: "ProductsCatalog",
          variables: {},
          fetch: fetchImpl,
        }),
      /read-only/,
    );
    assert.equal(called, false);
    assert.doesNotMatch(PRODUCTS_CATALOG, /\bmutation\b/i);
    assert.doesNotMatch(PRODUCT_VARIANTS, /\bmutation\b/i);
  });
});

describe("shopify product sync", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-product-test" });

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

  async function count(sql: string, params: unknown[] = []): Promise<number> {
    const result = await client.query<{ n: number }>(sql, params);
    return result.rows[0]?.n ?? 0;
  }

  async function ensureSkus(): Promise<void> {
    for (const code of ["SEL-9280A", "SEL-9280B", "SEL-9280C", "SEL-9280D"]) {
      const product = await client.query<{ id: string }>(
        `INSERT INTO products (product_code, design_code, name, notes)
         VALUES ($1, 'SEL-9280', $2, 'EXAMPLE: shopify product sync test')
         RETURNING id::text AS id`,
        [code, `EXAMPLE ${code}`],
      );
      await client.query(
        `INSERT INTO skus (product_id, sku_code, colour_no, notes)
         VALUES ($1::bigint, $2, NULL, 'EXAMPLE: shopify product sync test')`,
        [product.rows[0]?.id, code],
      );
    }
    await client.query(
      `INSERT INTO sku_aliases (sku_id, alias_text, alias_norm, source)
       SELECT id, 'chiffon 9280', normalize_sku_text('chiffon 9280'), 'other'
       FROM skus WHERE sku_code = 'SEL-9280B'`,
    );
    await client.query(
      `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, note)
       SELECT id, 1650.00, DATE '2026-08-19', 'manual', 'EXAMPLE: shopify product sync test'
       FROM skus WHERE sku_code IN ('SEL-9280C', 'SEL-9280D')`,
    );
  }

  function variant(input: { id: string; sku: string | null; inventory: string | null; title?: string }) {
    return {
      id: `gid://shopify/ProductVariant/${input.id}`,
      title: input.title ?? "Colour",
      sku: input.sku,
      inventoryItem: input.inventory ? { id: `gid://shopify/InventoryItem/${input.inventory}` } : null,
    };
  }

  function product(input: {
    id: string;
    title: string;
    variants: ReturnType<typeof variant>[];
    more?: boolean;
  }) {
    return {
      id: `gid://shopify/Product/${input.id}`,
      title: input.title,
      updatedAt: "2026-11-03T11:00:00Z",
      variants: {
        pageInfo: { hasNextPage: input.more === true, endCursor: input.more ? "var-cursor" : null },
        nodes: input.variants,
      },
    };
  }

  it("links matching variants, lists the rest, and does not create a SKU", async () => {
    await ensureSkus();
    const skusBefore = await count(`SELECT count(*)::int AS n FROM skus`);
    const productsBefore = await count(`SELECT count(*)::int AS n FROM products`);
    const outboxBefore = await count(`SELECT count(*)::int AS n FROM shopify_inventory_sync`);
    const calls: { url: string; operationName: string; query: string; variables: Record<string, unknown>; token: string }[] = [];
    const pages = [
      {
        data: {
          products: {
            pageInfo: { hasNextPage: true, endCursor: "prod-1" },
            nodes: [
              product({
                id: "92801001",
                title: "EXAMPLE chiffon A",
                more: true,
                variants: [variant({ id: "92802001", sku: "SEL-9280A", inventory: "92803001" })],
              }),
            ],
          },
        },
      },
      {
        data: {
          product: {
            variants: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [variant({ id: "92802003", sku: "SEL-9288Z", inventory: "92803003", title: "Unknown" })],
            },
          },
        },
      },
      {
        data: {
          products: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              product({
                id: "92801002",
                title: "EXAMPLE chiffon B",
                variants: [variant({ id: "92802002", sku: "chiffon 9280", inventory: "92803002" })],
              }),
              product({
                id: "92801003",
                title: "EXAMPLE duplicate",
                variants: [variant({ id: "92802004", sku: "SEL-9280A", inventory: "92803004" })],
              }),
              product({
                id: "92801004",
                title: "EXAMPLE blank",
                variants: [variant({ id: "92802005", sku: null, inventory: null, title: "No sku" })],
              }),
            ],
          },
        },
      },
    ];
    const fetchImpl: ShopifyFetch = async (url, init) => {
      const body = JSON.parse(init.body) as { query: string; operationName: string; variables: Record<string, unknown> };
      calls.push({
        url,
        operationName: body.operationName,
        query: body.query,
        variables: body.variables,
        token: init.headers["X-Shopify-Access-Token"] ?? "",
      });
      const payload = pages[calls.length - 1] ?? { data: { products: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      return { ok: true, status: 200, json: async () => payload };
    };

    const result = await runShopifyProductPoll(client, {
      storeDomain: SHOP,
      token: "fixture-admin-token",
      fetch: fetchImpl,
      isolate: false,
    });

    assert.equal(result.status, "finished");
    assert.equal(result.productsRead, 4);
    assert.equal(result.variantsRead, 5);
    assert.equal(result.variantsLinked, 2);
    assert.equal(result.variantsUnmatched, 2);
    assert.equal(result.variantsConflict, 1);
    assert.equal(result.rowsError, 0);
    assert.equal(result.pagesRead, 2);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.url, `https://${SHOP}/admin/api/2026-10/graphql.json`);
    assert.equal(calls[0]?.token, "fixture-admin-token");
    assert.equal(calls[0]?.operationName, "ProductsCatalog");
    assert.equal(calls[1]?.operationName, "ProductVariants");
    assert.equal(calls[1]?.variables.cursor, "var-cursor");
    assert.equal(calls[1]?.variables.id, "gid://shopify/Product/92801001");
    assert.equal(calls[2]?.variables.cursor, "prod-1");
    for (const call of calls) assert.doesNotMatch(call.query, /\bmutation\b/i);
    assert.equal(await count(`SELECT count(*)::int AS n FROM skus`), skusBefore);
    assert.equal(await count(`SELECT count(*)::int AS n FROM products`), productsBefore);
    assert.equal(await count(`SELECT count(*)::int AS n FROM shopify_inventory_sync`), outboxBefore);

    const linked = await client.query<{
      sku_code: string;
      variant_id: string;
      inventory_id: string;
      product_shopify_id: string;
    }>(
      `SELECT s.sku_code, s.shopify_variant_id::text AS variant_id,
              s.shopify_inventory_item_id::text AS inventory_id,
              p.shopify_product_id::text AS product_shopify_id
       FROM skus AS s
       JOIN products AS p ON p.id = s.product_id
       WHERE s.sku_code IN ('SEL-9280A', 'SEL-9280B')
       ORDER BY s.sku_code`,
    );
    assert.equal(linked.rows[0]?.sku_code, "SEL-9280A");
    assert.equal(linked.rows[0]?.variant_id, "92802001");
    assert.equal(linked.rows[0]?.inventory_id, "92803001");
    assert.equal(linked.rows[0]?.product_shopify_id, "92801001");
    assert.equal(linked.rows[1]?.sku_code, "SEL-9280B");
    assert.equal(linked.rows[1]?.variant_id, "92802002");
    assert.equal(linked.rows[1]?.inventory_id, "92803002");
    assert.equal(linked.rows[1]?.product_shopify_id, "92801002");

    const reviews = await client.query<{ variant_id: string; note: string | null; sku_text: string | null }>(
      `SELECT shopify_variant_id::text AS variant_id, conflict_note AS note, sku_text
       FROM shopify_variant_reviews
       WHERE status = 'open' AND shopify_variant_id IN (92802003, 92802004, 92802005)
       ORDER BY shopify_variant_id`,
    );
    assert.equal(reviews.rows.map((row) => row.variant_id).join(","), "92802003,92802004,92802005");
    assert.match(reviews.rows[1]?.note ?? "", /already linked to Shopify variant 92802001/);
    assert.equal(reviews.rows[2]?.sku_text, null);

    const order = await acceptShopifyWebhook(client, {
      rawBody: JSON.stringify({
        id: 9280001,
        admin_graphql_api_id: "gid://shopify/Order/9280001",
        name: "#9280",
        created_at: "2026-11-02T10:00:00+05:00",
        currency: "PKR",
        financial_status: "pending",
        current_total_price: "3200.00",
        current_total_discounts: "0.00",
        total_outstanding: "3200.00",
        payment_gateway_names: ["Cash on Delivery (COD)"],
        customer: { id: 92801001, first_name: "Hina", last_name: "Example", phone: "03009280001" },
        shipping_address: { name: "Hina Example", phone: "03009280001", city: "Lahore", address1: "9 Example Road" },
        line_items: [
          { id: 92812001, variant_id: 92802003, title: "Unknown print", quantity: 1, sku: "SEL-9288Z", price: "3200.00" },
          { id: 92812002, title: "Blue print", quantity: 1, sku: "BLUE-9280", price: "3200.00" },
          { id: 92812003, title: "Missing one", quantity: 1, sku: "SKU missing", price: "3200.00" },
          { id: 92812004, title: "Missing two", quantity: 1, sku: "SKU missing", price: "3200.00" },
        ],
      }),
      topic: "orders/create",
      webhookId: "wh-9280",
      shopDomain: SHOP,
    });
    assert.equal(order.body.ok, true);
    await client.query(
      `INSERT INTO shopify_variant_reviews (
         shopify_product_id, shopify_variant_id, shopify_inventory_item_id,
         product_title, variant_title, sku_text, sku_norm
       ) VALUES (
         92801006, 92802006, 92803006, 'Blue', 'One', 'BLUE-9280', normalize_sku_text('BLUE-9280')
       )`,
    );
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    const blueLine = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM order_lines WHERE shopify_line_item_id = 92812002`,
    );
    const blueLineId = blueLine.rows[0]?.id;
    assert.ok(blueLineId);
    const skuC = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9280C'`);
    const skuCId = skuC.rows[0]?.id;
    assert.ok(skuCId);
    const mappedLine = await mapShopifyOrderLine(client, { orderLineId: blueLineId, skuId: skuCId, actorId });
    assert.equal(mappedLine.skuCode, "SEL-9280C");
    assert.equal(mappedLine.aliasSaved, true);
    assert.equal(mappedLine.orderLinesMatched, 1);
    assert.equal(mappedLine.variantsLinked, 1);

    const blue = await client.query<{ sku_code: string; cost: string; variant_id: string; product_shopify_id: string; source: string }>(
      `SELECT s.sku_code, ol.unit_cost_snapshot::text AS cost,
              s.shopify_variant_id::text AS variant_id,
              p.shopify_product_id::text AS product_shopify_id,
              a.source::text AS source
       FROM order_lines AS ol
       JOIN skus AS s ON s.id = ol.sku_id
       JOIN products AS p ON p.id = s.product_id
       JOIN sku_aliases AS a ON a.sku_id = s.id AND a.alias_norm = 'BLUE-9280'
       WHERE ol.shopify_line_item_id = 92812002`,
    );
    assert.equal(blue.rows[0]?.sku_code, "SEL-9280C");
    assert.equal(blue.rows[0]?.cost, "1650.00");
    assert.equal(blue.rows[0]?.variant_id, "92802006");
    assert.equal(blue.rows[0]?.product_shopify_id, "92801006");
    assert.equal(blue.rows[0]?.source, "shopify");
    const audit = await client.query<{ reason: string }>(
      `SELECT reason FROM audit_log
       WHERE table_name = 'skus' AND row_id = $1::bigint AND changed_by = $2::bigint`,
      [skuCId, actorId],
    );
    assert.equal(audit.rows[0]?.reason, "shopify order line mapped");

    const review = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM shopify_variant_reviews WHERE shopify_variant_id = 92802003 AND status = 'open'`,
    );
    const reviewId = review.rows[0]?.id;
    assert.ok(reviewId);
    const skuD = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9280D'`);
    const skuDId = skuD.rows[0]?.id;
    assert.ok(skuDId);
    await client.query(`UPDATE skus SET status = 'discontinued' WHERE id = $1::bigint`, [skuDId]);
    await assert.rejects(
      () => mapShopifyVariantReview(client, { reviewId, skuId: skuDId, actorId }),
      (error: unknown) => error instanceof ShopifyMapError && /discontinued/.test(error.message),
    );
    await client.query(`UPDATE skus SET status = 'active' WHERE id = $1::bigint`, [skuDId]);
    const mappedVariant = await mapShopifyVariantReview(client, { reviewId, skuId: skuDId, actorId });
    assert.equal(mappedVariant.aliasSaved, true);
    assert.equal(mappedVariant.orderLinesMatched, 1);
    assert.match(mappedVariant.productNote ?? "", /already has Shopify product 92801001/);
    const unknown = await client.query<{ sku_code: string; variant_id: string; inventory_id: string; product_shopify_id: string | null }>(
      `SELECT s.sku_code, s.shopify_variant_id::text AS variant_id,
              s.shopify_inventory_item_id::text AS inventory_id,
              p.shopify_product_id::text AS product_shopify_id
       FROM order_lines AS ol
       JOIN skus AS s ON s.id = ol.sku_id
       JOIN products AS p ON p.id = s.product_id
       WHERE ol.shopify_line_item_id = 92812001`,
    );
    assert.equal(unknown.rows[0]?.sku_code, "SEL-9280D");
    assert.equal(unknown.rows[0]?.variant_id, "92802003");
    assert.equal(unknown.rows[0]?.inventory_id, "92803003");
    assert.equal(unknown.rows[0]?.product_shopify_id ?? null, null);
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM sku_aliases WHERE alias_norm = 'SEL-9288Z' AND source = 'shopify'`,
      ),
      1,
    );
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM sku_review_queue
         WHERE raw_norm = 'SEL-9288Z' AND source = 'shopify' AND status = 'mapped'`,
      ),
      1,
    );

    const missingLines = await client.query<{ id: string; line_no: number }>(
      `SELECT id::text AS id, line_no FROM order_lines
       WHERE shopify_line_item_id IN (92812003, 92812004)
       ORDER BY line_no`,
    );
    const firstMissing = missingLines.rows[0]?.id;
    assert.ok(firstMissing);
    const skuA = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9280A'`);
    const skuAId = skuA.rows[0]?.id;
    assert.ok(skuAId);
    const missingMap = await mapShopifyOrderLine(client, { orderLineId: firstMissing, skuId: skuAId, actorId });
    assert.equal(missingMap.aliasSaved, false);
    assert.equal(missingMap.orderLinesMatched, 1);
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM sku_aliases WHERE alias_norm = normalize_sku_text('SKU missing')`,
      ),
      0,
    );
    const missingLeft = await client.query<{ sku_id: string | null }>(
      `SELECT sku_id::text AS sku_id FROM order_lines WHERE shopify_line_item_id = 92812004`,
    );
    assert.equal(missingLeft.rows[0]?.sku_id ?? null, null);
    const missingSet = await client.query<{ sku_code: string }>(
      `SELECT s.sku_code FROM order_lines AS ol JOIN skus AS s ON s.id = ol.sku_id
       WHERE ol.shopify_line_item_id = 92812003`,
    );
    assert.equal(missingSet.rows[0]?.sku_code, "SEL-9280A");
    assert.equal(await count(`SELECT count(*)::int AS n FROM skus`), skusBefore);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  });

  it("records a failed poll when Shopify rejects the token", async () => {
    const fetchImpl: ShopifyFetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ errors: [{ message: "invalid token" }] }),
    });
    const result = await runShopifyProductPoll(client, {
      storeDomain: SHOP,
      token: "fixture-admin-token",
      fetch: fetchImpl,
      isolate: false,
    });
    assert.equal(result.status, "failed");
    assert.match(result.errorSummary ?? "", /401/);
    assert.equal(result.productsRead, 0);
  });
});
