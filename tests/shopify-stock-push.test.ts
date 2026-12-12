import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { assertReadOnlyShopifyDocument, postShopifyGraphql, type ShopifyFetch } from "../src/lib/shopify-graphql";
import {
  INVENTORY_AVAILABLE,
  INVENTORY_SET_QUANTITIES,
  assertShopifyInventoryDocument,
  formatStockPushLine,
  parseShopifyLocationId,
  parseShopifyStockPushArgs,
  postShopifyInventory,
  runShopifyStockPush,
  setShopifyStockSyncEnabled,
  stockPushBackoffSeconds,
  stockPushThrottleSeconds,
  type ShopifyInventoryFetch,
  type StockPushResult,
} from "../src/lib/shopify-inventory";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const SHOP = "example-selection.myshopify.com";
const LOCATION = "9191991";
const TOKEN = "fixture-admin-token";

type Recorded = { url: string; body: Record<string, unknown>; token: string };

function setOk(quantityAfter: number): unknown {
  return {
    data: {
      inventorySetQuantities: {
        inventoryAdjustmentGroup: {
          reason: "correction",
          changes: [{ name: "available", delta: 0, quantityAfterChange: quantityAfter }],
        },
        userErrors: [],
      },
    },
  };
}

function userError(message: string): unknown {
  return {
    data: {
      inventorySetQuantities: {
        inventoryAdjustmentGroup: null,
        userErrors: [{ field: ["input", "quantities", "0"], message, code: "ITEM_NOT_STOCKED_AT_LOCATION" }],
      },
    },
  };
}

function throttledBody(): unknown {
  return {
    errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    extensions: {
      cost: {
        requestedQueryCost: 100,
        throttleStatus: { currentlyAvailable: 0, restoreRate: 100 },
      },
    },
  };
}

function recorder(
  impl: (body: Record<string, unknown>, call: number) => { status?: number; json: unknown },
): { fetch: ShopifyInventoryFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl: ShopifyInventoryFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, body, token: init.headers["X-Shopify-Access-Token"] ?? "" });
    const result = impl(body, calls.length);
    const status = result.status ?? 200;
    return {
      ok: status < 400,
      status,
      headers: { get: () => null },
      json: async () => result.json,
    };
  };
  return { fetch: fetchImpl, calls };
}

function quantities(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const variables = body.variables as { input?: { name?: string; reason?: string; quantities?: Array<Record<string, unknown>> } };
  return variables.input?.quantities ?? [];
}

describe("shopify stock push request", () => {
  it("defaults to a dry run and refuses an unknown flag", () => {
    const dry = parseShopifyStockPushArgs([]);
    assert.equal(dry.ok && dry.mode, "dry_run");
    assert.equal(dry.ok && dry.reconcile, false);
    const apply = parseShopifyStockPushArgs(["--apply", "--reconcile"]);
    assert.equal(apply.ok && apply.mode, "apply");
    assert.equal(apply.ok && apply.reconcile, true);
    const both = parseShopifyStockPushArgs(["--apply", "--dry-run"]);
    assert.equal(both.ok, false);
    const unknown = parseShopifyStockPushArgs(["--store", "x"]);
    assert.equal(unknown.ok, false);
  });

  it("backs off and reads a Shopify location id", () => {
    assert.equal(stockPushBackoffSeconds(1), 60);
    assert.equal(stockPushBackoffSeconds(2), 120);
    assert.equal(stockPushBackoffSeconds(3), 240);
    assert.equal(stockPushBackoffSeconds(8), 3600);
    assert.equal(parseShopifyLocationId("gid://shopify/Location/9191991"), "9191991");
    assert.equal(parseShopifyLocationId("9191991"), "9191991");
    assert.equal(parseShopifyLocationId("https://evil.example/admin"), null);
    assert.equal(parseShopifyLocationId(""), null);
    assert.equal(stockPushThrottleSeconds(429, "4", null), 4);
    assert.equal(stockPushThrottleSeconds(200, null, throttledBody()), 1);
    assert.equal(stockPushThrottleSeconds(200, null, { errors: [{ message: "nope" }] }), null);
  });

  it("allows only the inventory set and the available read", async () => {
    assertShopifyInventoryDocument(INVENTORY_SET_QUANTITIES, "InventorySetQuantities");
    assertShopifyInventoryDocument(INVENTORY_AVAILABLE, "InventoryAvailable");
    assert.match(INVENTORY_SET_QUANTITIES, /inventorySetQuantities/);
    assert.match(INVENTORY_AVAILABLE, /names: \["available"\]/);
    assert.throws(() => assertReadOnlyShopifyDocument(INVENTORY_SET_QUANTITIES, "InventorySetQuantities"), /refuses/);
    let called = false;
    const fetchImpl: ShopifyInventoryFetch = async () => {
      called = true;
      throw new Error("fetch should not run");
    };
    await assert.rejects(
      () =>
        postShopifyInventory({
          storeDomain: SHOP,
          token: TOKEN,
          document: "mutation InventorySetQuantities { productDelete(input: {}) { deletedProductId } }",
          operationName: "InventorySetQuantities",
          variables: {},
          fetch: fetchImpl,
        }),
      /refuses/,
    );
    const orderFetch: ShopifyFetch = async () => {
      called = true;
      throw new Error("fetch should not run");
    };
    await assert.rejects(
      () =>
        postShopifyGraphql({
          storeDomain: SHOP,
          token: TOKEN,
          document: INVENTORY_SET_QUANTITIES,
          operationName: "InventorySetQuantities",
          variables: {},
          fetch: orderFetch,
        }),
      /refuses/,
    );
    assert.equal(called, false);
  });
});

describe("shopify stock push", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-stock-test" });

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

  async function userId(email: string): Promise<string> {
    const result = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [email]);
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function locationId(code: string): Promise<string> {
    const result = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = $1`, [code]);
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function insertSku(code: string, item: string | null, notes = "EXAMPLE: stock push test"): Promise<string> {
    const design = code.slice(0, -1);
    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, design_code, name, notes)
       VALUES ($1, $2, $1, $3)
       RETURNING id::text AS id`,
      [code, design, notes],
    );
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code, colour_no, shopify_inventory_item_id, notes)
       VALUES ($1::bigint, $2, NULL, $3::bigint, $4)
       RETURNING id::text AS id`,
      [product.rows[0]?.id, code, item, notes],
    );
    const id = sku.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function openBalance(skuId: string, qty: number, key: string, location = "WH"): Promise<void> {
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, $3::int, $4, 'EXAMPLE', now(), $5::bigint)`,
      [skuId, await locationId(location), qty, key, await userId("owner.placeholder@selection.pk")],
    );
  }

  async function enableSync(): Promise<void> {
    const actor = await userId("owner.placeholder@selection.pk");
    await client.query(
      `UPDATE stock_opening_review
       SET status = 'ignored', resolved_at = now(), resolved_by = $1::bigint
       WHERE status = 'open'`,
      [actor],
    );
    await setShopifyStockSyncEnabled(client, { enabled: true, actorId: actor });
  }

  async function holdReconcile(): Promise<void> {
    await client.query(`UPDATE app_settings SET value = $1 WHERE key = 'shopify_inventory_last_reconcile_at'`, [
      new Date().toISOString(),
    ]);
  }

  async function makeDue(skuId: string): Promise<void> {
    await client.query(
      `UPDATE shopify_inventory_sync SET not_before = now() WHERE sku_id = $1::bigint AND status = 'pending'`,
      [skuId],
    );
  }

  async function push(args: {
    mode?: "dry_run" | "apply";
    skuIds: string[];
    fetch: ShopifyInventoryFetch;
    reconcile?: boolean;
    skipExampleSkus?: boolean;
    storeDomain?: string;
    locationId?: string;
    sleeps?: { n: number };
  }): Promise<StockPushResult> {
    return runShopifyStockPush(client, {
      mode: args.mode ?? "apply",
      reconcile: args.reconcile,
      storeDomain: args.storeDomain ?? SHOP,
      token: TOKEN,
      locationId: args.locationId ?? LOCATION,
      fetch: args.fetch,
      isolate: false,
      skipExampleSkus: args.skipExampleSkus ?? false,
      skuIds: args.skuIds,
      sleep: async () => {
        if (args.sleeps) args.sleeps.n += 1;
      },
    });
  }

  it("keeps the switch off and blocks it while opening review is open", async () => {
    const setting = await client.query<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = 'shopify_inventory_sync_enabled'`,
    );
    assert.equal(setting.rows[0]?.value, "false");
    const actor = await userId("owner.placeholder@selection.pk");
    await assert.rejects(
      () => setShopifyStockSyncEnabled(client, { enabled: true, actorId: actor }),
      /opening-stock review/,
    );
  });

  it("queues a linked SKU when the switch turns on, and ignores a SKU with no inventory item", async () => {
    const linked = await insertSku("SEL-9191A", "9191001");
    const plain = await insertSku("SEL-9192A", null);
    await openBalance(linked, 4, "opening:test:9191");
    await enableSync();
    const rows = await client.query<{ sku_id: string; trigger: string; status: string; qty: number | null }>(
      `SELECT sku_id::text AS sku_id, trigger::text AS trigger, status::text AS status, qty_sent AS qty
       FROM shopify_inventory_sync
       WHERE sku_id = ANY($1::bigint[])`,
      [[linked, plain]],
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0]?.sku_id, linked);
    assert.equal(rows.rows[0]?.trigger, "sync_enabled");
    assert.equal(rows.rows[0]?.status, "pending");
    assert.equal(rows.rows[0]?.qty, null);

    await client.query(
      `SELECT post_stock_movement(
         $1::bigint, $2::bigint, 'purchase', 1, 'purchase_doc', 'purchase:9191:a', p_actor => $3::bigint
       )`,
      [linked, await locationId("WH"), await userId("owner.placeholder@selection.pk")],
    );
    await client.query(
      `SELECT post_stock_movement(
         $1::bigint, $2::bigint, 'purchase', 1, 'purchase_doc', 'purchase:9191:b', p_actor => $3::bigint
       )`,
      [linked, await locationId("WH"), await userId("owner.placeholder@selection.pk")],
    );
    const open = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM shopify_inventory_sync WHERE sku_id = $1::bigint AND status IN ('pending', 'sending')`,
      [linked],
    );
    assert.equal(open.rows[0]?.n, 1);
  });

  it("logs available stock in a dry run and does not call Shopify", async () => {
    const skuId = await insertSku("SEL-9193A", "9193001");
    const dmgOnly = await insertSku("SEL-9194A", "9194001");
    const unlinked = await insertSku("SEL-9195A", null);
    await openBalance(skuId, 4, "opening:test:9193");
    await openBalance(dmgOnly, 9, "opening:test:9194-dmg", "DMG");
    await client.query(`UPDATE skus SET shopify_stock_sync_enabled = false WHERE id = $1::bigint`, [dmgOnly]);
    let called = false;
    const fetchImpl: ShopifyInventoryFetch = async () => {
      called = true;
      throw new Error("fetch should not run");
    };
    const result = await push({
      mode: "dry_run",
      skuIds: [skuId, dmgOnly, unlinked],
      fetch: fetchImpl,
    });
    assert.equal(called, false);
    assert.equal(result.wouldSend, 1);
    assert.equal(result.sent, 0);
    const line = result.lines.find((row) => row.skuCode === "SEL-9193A");
    assert.equal(line?.qty, 4);
    assert.equal(line?.action, "would_send");
    assert.equal(line?.detail, "The global switch is off.");
    assert.equal(result.lines.some((row) => row.skuCode === "SEL-9194A"), false);
    assert.equal(result.lines.some((row) => row.skuCode === "SEL-9195A"), false);
    assert.match(formatStockPushLine(line ?? result.lines[0]!), /SEL-9193A/);
    assert.doesNotMatch(formatStockPushLine(line ?? result.lines[0]!), /fixture-admin-token/);
  });

  it("pushes warehouse available, floors at zero, and leaves the number unchanged at dispatch", async () => {
    const skuId = await insertSku("SEL-9196A", "9196001");
    await openBalance(skuId, 5, "opening:test:9196");
    await client.query(
      `SELECT post_stock_movement(
         $1::bigint, $2::bigint, 'return_receipt', 9, 'return_receipt', 'return_line:9196:damaged',
         p_actor => $3::bigint
       )`,
      [skuId, await locationId("DMG"), await userId("owner.placeholder@selection.pk")],
    );
    const fetchImpl: ShopifyInventoryFetch = async () => {
      throw new Error("fetch should not run");
    };
    const before = await push({ mode: "dry_run", skuIds: [skuId], fetch: fetchImpl });
    assert.equal(before.lines[0]?.qty, 5);

    const customer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name) VALUES ('03009196001', 'Stock push') RETURNING id::text AS id`,
    );
    const order = await client.query<{ id: string }>(
      `INSERT INTO orders (order_no, channel, customer_id, order_date, status, payment_mode, sale_amount)
       VALUES ('T-PUSH-9196', 'manual', $1::bigint, DATE '2026-11-02', 'confirmed', 'bank_prepaid', 2000)
       RETURNING id::text AS id`,
      [customer.rows[0]?.id],
    );
    const orderId = order.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, NULL, 'confirmed', 'user')`,
      [orderId],
    );
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price)
       VALUES ($1::bigint, 1, $2::bigint, 2, 1000)`,
      [orderId, skuId],
    );
    const demanded = await push({ mode: "dry_run", skuIds: [skuId], fetch: fetchImpl });
    assert.equal(demanded.lines[0]?.qty, 3);

    const actor = await userId("dispatch.placeholder@selection.pk");
    const shipment = await client.query<{ id: string }>(
      `SELECT book_shipment(
         ARRAY[$1::bigint], 'hand_delivered'::delivery_method, NULL, NULL, NULL, false,
         'EXAMPLE: handed over', $2::bigint
       )::text AS id`,
      [orderId, actor],
    );
    await client.query(`SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint)`, [shipment.rows[0]?.id, actor]);
    const dispatched = await push({ mode: "dry_run", skuIds: [skuId], fetch: fetchImpl });
    assert.equal(dispatched.lines[0]?.qty, 3);

    const short = await insertSku("SEL-9197A", "9197001");
    await openBalance(short, 2, "opening:test:9197");
    const shortCustomer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name) VALUES ('03009197001', 'Short stock') RETURNING id::text AS id`,
    );
    const shortOrder = await client.query<{ id: string }>(
      `INSERT INTO orders (order_no, channel, customer_id, order_date, status, sale_amount)
       VALUES ('T-PUSH-9197', 'manual', $1::bigint, DATE '2026-11-02', 'placed', 5000)
       RETURNING id::text AS id`,
      [shortCustomer.rows[0]?.id],
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, NULL, 'placed', 'user')`,
      [shortOrder.rows[0]?.id],
    );
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price)
       VALUES ($1::bigint, 1, $2::bigint, 5, 1000)`,
      [shortOrder.rows[0]?.id, short],
    );
    const floored = await push({ mode: "dry_run", skuIds: [short], fetch: fetchImpl });
    assert.equal(floored.lines[0]?.qty, 0);
  });

  it("sets Shopify available for due linked SKUs and logs the quantity", async () => {
    const first = await insertSku("SEL-9198A", "9198001");
    const second = await insertSku("SEL-9198B", "9198002");
    await openBalance(first, 4, "opening:test:9198a");
    await openBalance(second, 7, "opening:test:9198b");
    await enableSync();
    await holdReconcile();
    const recorded = recorder(() => ({ json: setOk(4) }));
    const result = await push({ skuIds: [first, second], fetch: recorded.fetch });
    assert.equal(result.sent, 2);
    assert.equal(result.failed, 0);
    assert.equal(recorded.calls.length, 1);
    assert.equal(recorded.calls[0]?.url, `https://${SHOP}/admin/api/2026-10/graphql.json`);
    assert.equal(recorded.calls[0]?.token, TOKEN);
    assert.equal(recorded.calls[0]?.body.operationName, "InventorySetQuantities");
    const sent = quantities(recorded.calls[0]?.body ?? {});
    assert.equal(sent.length, 2);
    const byItem = new Map(sent.map((row) => [row.inventoryItemId, row]));
    assert.deepEqual(byItem.get("gid://shopify/InventoryItem/9198001"), {
      inventoryItemId: "gid://shopify/InventoryItem/9198001",
      locationId: "gid://shopify/Location/9191991",
      quantity: 4,
      changeFromQuantity: null,
    });
    assert.equal(byItem.get("gid://shopify/InventoryItem/9198002")?.quantity, 7);
    const input = (recorded.calls[0]?.body.variables as { input?: { name?: string; reason?: string } }).input;
    assert.equal(input?.name, "available");
    assert.equal(input?.reason, "correction");
    const stored = await client.query<{ qty: number; location: string; status: string; available: number }>(
      `SELECT qty_sent AS qty, shopify_location_id::text AS location, status::text AS status, qty_software_available AS available
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [first],
    );
    assert.equal(stored.rows[0]?.status, "sent");
    assert.equal(stored.rows[0]?.qty, 4);
    assert.equal(stored.rows[0]?.available, 4);
    assert.equal(stored.rows[0]?.location, LOCATION);
  });

  it("does not call Shopify while the switch is off, for an example SKU, or without an inventory item", async () => {
    const example = await insertSku("SEL-9199A", "9199001", "EXAMPLE: stock push test");
    await openBalance(example, 3, "opening:test:9199");
    const off = recorder(() => ({ json: setOk(3) }));
    const blocked = await push({ skuIds: [example], fetch: off.fetch, skipExampleSkus: false });
    assert.match(blocked.errorSummary ?? "", /off/);
    assert.equal(off.calls.length, 0);

    await enableSync();
    await holdReconcile();
    const skippedExample = recorder(() => ({ json: setOk(3) }));
    const exampleResult = await push({ skuIds: [example], fetch: skippedExample.fetch, skipExampleSkus: true });
    assert.equal(skippedExample.calls.length, 0);
    assert.equal(exampleResult.skipped, 1);
    assert.equal(exampleResult.lines[0]?.action, "skipped");

    const plain = await insertSku("SEL-9200A", null, "stock push plain");
    await client.query(
      `INSERT INTO shopify_inventory_sync (sku_id, trigger, status, not_before)
       VALUES ($1::bigint, 'manual', 'pending', now())`,
      [plain],
    );
    const plainFetch = recorder(() => ({ json: setOk(0) }));
    const plainResult = await push({ skuIds: [plain], fetch: plainFetch.fetch, skipExampleSkus: false });
    assert.equal(plainFetch.calls.length, 0);
    assert.equal(plainResult.skipped, 1);
    const status = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [plain],
    );
    assert.equal(status.rows[0]?.status, "skipped");
  });

  it("retries a rejection with backoff and marks the row failed at the limit", async () => {
    const skuId = await insertSku("SEL-9201A", "9201001", "stock push retry");
    await openBalance(skuId, 2, "opening:test:9201");
    await enableSync();
    await holdReconcile();
    await client.query(`UPDATE app_settings SET value = '2' WHERE key = 'shopify_sync_max_attempts'`);
    const first = recorder(() => ({ status: 500, json: { errors: [{ message: "unavailable" }] } }));
    const retried = await push({ skuIds: [skuId], fetch: first.fetch });
    assert.equal(first.calls.length, 1);
    assert.equal(retried.retried, 1);
    assert.equal(retried.failed, 0);
    const waiting = await client.query<{ status: string; attempts: number; wait: boolean }>(
      `SELECT status::text AS status, attempts, not_before > now() AS wait
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(waiting.rows[0]?.status, "pending");
    assert.equal(waiting.rows[0]?.attempts, 1);
    assert.equal(waiting.rows[0]?.wait, true);

    await makeDue(skuId);
    const second = recorder(() => ({ json: userError("not stocked at the location") }));
    const failed = await push({ skuIds: [skuId], fetch: second.fetch });
    assert.equal(failed.failed, 1);
    const row = await client.query<{ status: string; attempts: number; error: string }>(
      `SELECT status::text AS status, attempts, last_error AS error
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(row.rows[0]?.status, "failed");
    assert.equal(row.rows[0]?.attempts, 2);
    assert.match(row.rows[0]?.error ?? "", /not stocked/);
  });

  it("waits out a rate limit and then sends without burning the try", async () => {
    const skuId = await insertSku("SEL-9202A", "9202001", "stock push throttle");
    await openBalance(skuId, 6, "opening:test:9202");
    await enableSync();
    await holdReconcile();
    let calls = 0;
    const sleeps = { n: 0 };
    const recorded = recorder(() => {
      calls += 1;
      if (calls === 1) return { json: throttledBody() };
      return { json: setOk(6) };
    });
    const result = await push({ skuIds: [skuId], fetch: recorded.fetch, sleeps });
    assert.equal(result.sent, 1);
    assert.equal(result.throttled, false);
    assert.equal(sleeps.n, 1);
    assert.equal(recorded.calls.length, 2);
    const row = await client.query<{ status: string; attempts: number; qty: number }>(
      `SELECT status::text AS status, attempts, qty_sent AS qty
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(row.rows[0]?.status, "sent");
    assert.equal(row.rows[0]?.attempts, 1);
    assert.equal(row.rows[0]?.qty, 6);
  });

  it("puts the row back when Shopify stays throttled", async () => {
    const skuId = await insertSku("SEL-9203A", "9203001", "stock push throttle hold");
    await openBalance(skuId, 1, "opening:test:9203");
    await enableSync();
    await holdReconcile();
    const sleeps = { n: 0 };
    const recorded = recorder(() => ({ json: throttledBody() }));
    const result = await push({ skuIds: [skuId], fetch: recorded.fetch, sleeps });
    assert.equal(result.sent, 0);
    assert.equal(result.throttled, true);
    assert.equal(recorded.calls.length, 3);
    assert.equal(sleeps.n, 2);
    const row = await client.query<{ status: string; attempts: number; error: string }>(
      `SELECT status::text AS status, attempts, last_error AS error
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(row.rows[0]?.status, "pending");
    assert.equal(row.rows[0]?.attempts, 0);
    assert.match(row.rows[0]?.error ?? "", /rate limit/);
  });

  it("reconciles by setting only the SKU whose Shopify available differs", async () => {
    const low = await insertSku("SEL-9204A", "9204001", "stock push reconcile low");
    const same = await insertSku("SEL-9205A", "9205001", "stock push reconcile same");
    await openBalance(low, 4, "opening:test:9204");
    await openBalance(same, 4, "opening:test:9205");
    await enableSync();
    await client.query(`DELETE FROM shopify_inventory_sync WHERE sku_id = ANY($1::bigint[])`, [[low, same]]);
    const recorded = recorder((body) => {
      if (body.operationName === "InventoryAvailable") {
        const ids = (body.variables as { ids?: string[] }).ids ?? [];
        return {
          json: {
            data: {
              nodes: ids.map((id) => ({
                id,
                inventoryLevel: {
                  quantities: [{ name: "available", quantity: id.endsWith("9204001") ? 1 : 4 }],
                },
              })),
            },
          },
        };
      }
      return { json: setOk(4) };
    });
    const result = await push({ skuIds: [low, same], fetch: recorded.fetch, reconcile: true });
    assert.equal(result.reconcileRan, true);
    assert.equal(result.sent, 1);
    const names = recorded.calls.map((call) => call.body.operationName);
    assert.deepEqual(names, ["InventoryAvailable", "InventorySetQuantities"]);
    const sent = quantities(recorded.calls[1]?.body ?? {});
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.inventoryItemId, "gid://shopify/InventoryItem/9204001");
    assert.equal(sent[0]?.quantity, 4);
    const before = await client.query<{ qty: number | null; shopify: number | null; status: string }>(
      `SELECT qty_sent AS qty, qty_shopify_before AS shopify, status::text AS status
       FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [low],
    );
    assert.equal(before.rows[0]?.status, "sent");
    assert.equal(before.rows[0]?.qty, 4);
    assert.equal(before.rows[0]?.shopify, 1);
    const untouched = await client.query(
      `SELECT 1 FROM shopify_inventory_sync WHERE sku_id = $1::bigint`,
      [same],
    );
    assert.equal(untouched.rowCount, 0);
  });

  it("refuses a store host that is not myshopify.com before any request", async () => {
    const skuId = await insertSku("SEL-9206A", "9206001", "stock push host");
    await openBalance(skuId, 1, "opening:test:9206");
    await enableSync();
    await holdReconcile();
    let called = false;
    const fetchImpl: ShopifyInventoryFetch = async () => {
      called = true;
      throw new Error("fetch should not run");
    };
    const result = await push({
      skuIds: [skuId],
      fetch: fetchImpl,
      storeDomain: "https://evil.example/admin",
    });
    assert.equal(called, false);
    assert.match(result.errorSummary ?? "", /myshopify\.com/);
  });
});
