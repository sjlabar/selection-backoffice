import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { runOrderImport } from "../src/lib/import-orders";
import { runShipmentImport } from "../src/lib/import-shipments";
import { acceptShopifyWebhook } from "../src/lib/shopify-order";
import { setShopifyCutover } from "../src/lib/shopify-live";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;
const SHOP = "example-selection.myshopify.com";

const HEADER =
  "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Courier,CN/Tracking #,Status,Order Stage\n";

function sheetRow(fields: {
  date?: string;
  orderNo: string;
  phone: string;
  sale?: string;
  courier?: string;
  cn?: string;
  status: string;
}): string {
  const sale = fields.sale ?? "1500";
  return `${fields.date ?? "2027-01-02"},Shopify,${fields.orderNo},Example,${fields.phone},SEL-9001A,1,${sale},0,${sale},COD,Pending,${fields.courier ?? ""},${fields.cn ?? ""},${fields.status},${fields.status}\n`;
}

function restOrder(fields: {
  id: number;
  name: string;
  phone: string;
  createdAt?: string;
  cancelledAt?: string | null;
  sale?: string;
}): Record<string, unknown> {
  const sale = fields.sale ?? "1500.00";
  return {
    id: fields.id,
    admin_graphql_api_id: `gid://shopify/Order/${fields.id}`,
    name: fields.name,
    order_number: Number(fields.name.replace("#", "")),
    created_at: fields.createdAt ?? "2027-01-02T10:00:00+05:00",
    updated_at: fields.createdAt ?? "2027-01-02T10:05:00+05:00",
    cancelled_at: fields.cancelledAt ?? null,
    currency: "PKR",
    financial_status: "pending",
    fulfillment_status: null,
    tags: "",
    note: "EXAMPLE: shopify sheet reimport fixture",
    current_total_price: sale,
    current_total_discounts: "0.00",
    total_outstanding: sale,
    payment_gateway_names: ["Cash on Delivery (COD)"],
    phone: fields.phone,
    customer: {
      id: fields.id + 1000,
      first_name: "Example",
      last_name: "Buyer",
      phone: fields.phone,
    },
    shipping_address: {
      name: "Example Buyer",
      phone: fields.phone,
      city: "Lahore",
      address1: "1 Example Street",
    },
    line_items: [
      {
        id: fields.id + 2000,
        variant_id: null,
        title: "EXAMPLE suit",
        quantity: 1,
        current_quantity: 1,
        sku: "SEL-9001A",
        price: sale,
        total_discount: "0.00",
      },
    ],
  };
}

describe("shopify sheet re-import", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shopify-sheet-reimport" });
  let directory = "";
  let actorId = "";

  before(async () => {
    await client.connect();
    await client.query("BEGIN");
    directory = await mkdtemp(path.join(tmpdir(), "shopify-sheet-"));
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'owner.placeholder@selection.pk'`,
    );
    actorId = actor.rows[0]?.id ?? "";
    assert.ok(actorId);
    const cutover = await setShopifyCutover(client, { value: "2027-01-02", actorId });
    assert.equal(cutover.toISOString(), "2027-01-01T19:00:00.000Z");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function writeSheet(name: string, body: string): Promise<string> {
    const filePath = path.join(directory, name);
    await writeFile(filePath, HEADER + body);
    return filePath;
  }

  async function syncOrder(fields: {
    id: number;
    name: string;
    phone: string;
    cancelledAt?: string | null;
    webhookId: string;
    topic?: "orders/create" | "orders/updated" | "orders/cancelled";
  }) {
    return acceptShopifyWebhook(client, {
      rawBody: JSON.stringify(
        restOrder({
          id: fields.id,
          name: fields.name,
          phone: fields.phone,
          cancelledAt: fields.cancelledAt,
        }),
      ),
      topic: fields.topic ?? (fields.cancelledAt ? "orders/cancelled" : "orders/create"),
      webhookId: fields.webhookId,
      shopDomain: SHOP,
    });
  }

  async function importOrders(filePath: string, sourceName: string, snapshot?: Date) {
    return runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      example: true,
      snapshotTakenAt: snapshot,
      manageTransaction: false,
    });
  }

  async function importShipments(filePath: string, sourceName: string, ordersSource: string, snapshot?: Date) {
    return runShipmentImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      ordersSourceName: ordersSource,
      example: true,
      snapshotTakenAt: snapshot,
      manageTransaction: false,
    });
  }

  it("brings a Shopify-synced order forward from the sheet, creates the parcel, and counts P&L once", async () => {
    const source = "EXAMPLE: shopify sheet walk";
    const created = await syncOrder({
      id: 9601001,
      name: "#9601",
      phone: "03009601001",
      webhookId: "wh-9601-create",
    });
    assert.equal(created.body.action, "inserted");
    const opened = await client.query<{ status: string; n: number }>(
      `SELECT status::text AS status, count(*)::int AS n FROM orders WHERE order_no = '#9601' GROUP BY status`,
    );
    assert.equal(opened.rows[0]?.status, "placed");
    assert.equal(opened.rows[0]?.n, 1);

    const confirmed = await writeSheet(
      "walk-1.example.csv",
      sheetRow({ orderNo: "#9601", phone: "03009601001", status: "Confirmed" }),
    );
    const first = await importOrders(confirmed, source, new Date("2027-01-02T11:00:00+05:00"));
    assert.equal(first.report?.outcomes.applied, 1);
    const afterConfirm = await client.query<{ status: string; linked: boolean }>(
      `SELECT o.status::text AS status,
              EXISTS (
                SELECT 1 FROM import_row_links AS l
                WHERE l.target_table = 'orders' AND l.target_id = o.id AND l.source_name = $1
              ) AS linked
       FROM orders AS o WHERE o.order_no = '#9601'`,
      [source],
    );
    assert.equal(afterConfirm.rows[0]?.status, "confirmed");
    assert.equal(afterConfirm.rows[0]?.linked, true);

    const dispatched = await writeSheet(
      "walk-2.example.csv",
      sheetRow({
        orderNo: "#9601",
        phone: "03009601001",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000601",
      }),
    );
    await importOrders(dispatched, source, new Date("2027-01-03T11:00:00+05:00"));
    const shipped = await importShipments(dispatched, `${source} / shipments`, source, new Date("2027-01-03T11:00:00+05:00"));
    assert.equal((shipped.report?.outcomes.imported ?? 0) + (shipped.rowsImported ?? 0) >= 1, true);
    const parcel = await client.query<{ status: string; cn: string; orders: number }>(
      `SELECT o.status::text AS status, s.cn, count(*) OVER ()::int AS orders
       FROM orders AS o
       JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
       JOIN shipments AS s ON s.id = so.shipment_id
       WHERE o.order_no = '#9601'`,
    );
    assert.equal(parcel.rows[0]?.status, "dispatched");
    assert.equal(parcel.rows[0]?.cn, "564152690000601");
    assert.equal(parcel.rowCount, 1);

    const delivered = await writeSheet(
      "walk-3.example.csv",
      sheetRow({
        date: "2027-01-02",
        orderNo: "#9601",
        phone: "03009601001",
        status: "Delivered",
        courier: "M&P",
        cn: "564152690000601",
      }),
    );
    const runAt = new Date("2027-01-04T11:00:00+05:00");
    await importOrders(delivered, source, runAt);
    await importShipments(delivered, `${source} / shipments`, source, runAt);

    const copies = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE order_no = '#9601'`);
    assert.equal(copies.rows[0]?.n, 1);
    const history = await client.query<{ to_status: string; change_source: string }>(
      `SELECT h.to_status::text AS to_status, h.change_source
       FROM order_status_history AS h
       JOIN orders AS o ON o.id = h.order_id
       WHERE o.order_no = '#9601'
       ORDER BY h.changed_at, h.id`,
    );
    assert.deepEqual(
      history.rows.map((row) => row.to_status),
      ["placed", "confirmed", "dispatched", "delivered"],
    );
    assert.equal(history.rows[0]?.change_source, "shopify");
    assert.equal(history.rows.slice(1).every((row) => row.change_source === "import"), true);

    const pnl = await client.query<{ n: number; day: string }>(
      `SELECT count(*)::int AS n,
              to_char(min(e.changed_at) AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS day
       FROM pnl_order_events AS e
       JOIN orders AS o ON o.id = e.order_id
       WHERE o.order_no = '#9601' AND e.to_status = 'delivered'`,
    );
    assert.equal(pnl.rows[0]?.n, 1);
    assert.equal(pnl.rows[0]?.day, "2027-01-04");

    const againOrders = await importOrders(delivered, source, runAt);
    const againShip = await importShipments(delivered, `${source} / shipments`, source, runAt);
    assert.equal(againOrders.rowsUnchanged, 1);
    assert.equal(againOrders.report?.outcomes.applied, 0);
    assert.equal(againShip.rowsUnchanged, 1);
    const stillOne = await client.query<{ orders: number; shipments: number }>(
      `SELECT
         (SELECT count(*)::int FROM orders WHERE order_no = '#9601') AS orders,
         (SELECT count(*)::int FROM shipments AS s
            JOIN shipment_orders AS so ON so.shipment_id = s.id
            JOIN orders AS o ON o.id = so.order_id
           WHERE o.order_no = '#9601') AS shipments`,
    );
    assert.equal(stillOne.rows[0]?.orders, 1);
    assert.equal(stillOne.rows[0]?.shipments, 1);
  });

  it("keeps a Shopify-cancelled order cancelled when the sheet still says Confirmed", async () => {
    const source = "EXAMPLE: shopify sheet cancelled";
    await syncOrder({
      id: 9602001,
      name: "#9602",
      phone: "03009601002",
      webhookId: "wh-9602-create",
    });
    const cancelled = await syncOrder({
      id: 9602001,
      name: "#9602",
      phone: "03009601002",
      cancelledAt: "2027-01-02T12:00:00+05:00",
      webhookId: "wh-9602-cancel",
      topic: "orders/cancelled",
    });
    assert.equal(cancelled.body.ok, true);
    const before = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9602'`);
    assert.equal(before.rows[0]?.status, "cancelled");

    const sheet = await writeSheet(
      "cancel-1.example.csv",
      sheetRow({ orderNo: "#9602", phone: "03009601002", status: "Confirmed" }),
    );
    const result = await importOrders(sheet, source, new Date("2027-01-02T13:00:00+05:00"));
    assert.equal(result.report?.outcomes.skipped_for_review, 1);
    const after = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9602'`);
    assert.equal(after.rows[0]?.status, "cancelled");
  });

  it("keeps a staff-edited Shopify order on the review list", async () => {
    const source = "EXAMPLE: shopify sheet staff";
    await syncOrder({
      id: 9603001,
      name: "#9603",
      phone: "03009601003",
      webhookId: "wh-9603-create",
    });
    const staff = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const order = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9603'`);
    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [order.rows[0]?.id, staff.rows[0]?.id]);

    const sheet = await writeSheet(
      "staff-1.example.csv",
      sheetRow({
        orderNo: "#9603",
        phone: "03009601003",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000603",
      }),
    );
    const skipped = await importOrders(sheet, source, new Date("2027-01-02T14:00:00+05:00"));
    assert.equal(skipped.report?.outcomes.skipped_for_review, 1);
    assert.equal(skipped.report?.reviewRows[0]?.issueCodes.includes("human_edited"), true);
    const stored = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9603'`);
    assert.equal(stored.rows[0]?.status, "confirmed");
    const review = await client.query<{ issue_code: string; status: string }>(
      `SELECT issue_code, status::text AS status
       FROM import_review_items
       WHERE source_name = $1 AND source_key = 'sheet_orders:#9603' AND issue_code = 'human_edited'`,
      [source],
    );
    assert.equal(review.rows[0]?.status, "open");
  });

  it("opens the existing cancel-after-dispatch review when Shopify cancels a sheet-dispatched order", async () => {
    const source = "EXAMPLE: shopify sheet cancel after dispatch";
    await syncOrder({
      id: 9604001,
      name: "#9604",
      phone: "03009601004",
      webhookId: "wh-9604-create",
    });
    const dispatched = await writeSheet(
      "dispatch-cancel.example.csv",
      sheetRow({
        orderNo: "#9604",
        phone: "03009601004",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000604",
      }),
    );
    await importOrders(dispatched, source, new Date("2027-01-03T11:00:00+05:00"));
    await importShipments(dispatched, `${source} / shipments`, source, new Date("2027-01-03T11:00:00+05:00"));
    await syncOrder({
      id: 9604001,
      name: "#9604",
      phone: "03009601004",
      cancelledAt: "2027-01-03T15:00:00+05:00",
      webhookId: "wh-9604-cancel",
      topic: "orders/cancelled",
    });
    const stored = await client.query<{ status: string; reviews: number }>(
      `SELECT o.status::text AS status,
              (SELECT count(*)::int FROM shopify_cancel_reviews AS r WHERE r.order_id = o.id AND r.status = 'open') AS reviews
       FROM orders AS o WHERE o.order_no = '#9604'`,
    );
    assert.equal(stored.rows[0]?.status, "dispatched");
    assert.equal(stored.rows[0]?.reviews, 1);
  });

  it("still re-imports a pre-cutover sheet order the way it did before Shopify sync", async () => {
    const source = "EXAMPLE: pre-cutover sheet";
    const first = await writeSheet(
      "pre-1.example.csv",
      sheetRow({ date: "2026-12-20", orderNo: "#9605", phone: "03009601005", status: "Confirmed" }),
    );
    const imported = await importOrders(first, source, new Date("2026-12-20T11:00:00+05:00"));
    assert.equal(imported.rowsImported, 1);
    const second = await writeSheet(
      "pre-2.example.csv",
      sheetRow({
        date: "2026-12-20",
        orderNo: "#9605",
        phone: "03009601005",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000605",
      }),
    );
    const applied = await importOrders(second, source, new Date("2027-01-02T11:00:00+05:00"));
    assert.equal(applied.report?.outcomes.applied, 1);
    const stored = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9605'`);
    assert.equal(stored.rows[0]?.status, "dispatched");
  });
});
