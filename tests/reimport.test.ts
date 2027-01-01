import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { runOrderImport } from "../src/lib/import-orders";
import { runShipmentImport } from "../src/lib/import-shipments";
import { statusSteps } from "../src/lib/import-reapply";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const HEADER =
  "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Courier,CN/Tracking #,Status,Order Stage\n";

function row(fields: {
  date?: string;
  orderNo: string;
  phone: string;
  sale?: string;
  advance?: string;
  cod?: string;
  mode?: string;
  courier?: string;
  cn?: string;
  status: string;
}): string {
  const sale = fields.sale ?? "1500";
  const advance = fields.advance ?? "0";
  const mode = fields.mode ?? "COD";
  const cod = fields.cod ?? (mode === "COD" ? sale : "0");
  return `${fields.date ?? "2026-11-02"},Shopify,${fields.orderNo},Example,${fields.phone},SEL-9001A,1,${sale},${advance},${cod},${mode},Pending,${fields.courier ?? ""},${fields.cn ?? ""},${fields.status},${fields.status}\n`;
}

describe("daily re-import status steps", () => {
  it("walks forward and allows delivered to returned", () => {
    assert.deepEqual(statusSteps("confirmed", "delivered"), ["dispatched", "delivered"]);
    assert.deepEqual(statusSteps("delivered", "returned"), ["returned"]);
    assert.equal(statusSteps("dispatched", "cancelled"), null);
    assert.equal(statusSteps("delivered", "confirmed"), null);
  });
});

describe("daily re-import", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-reimport-test" });
  let directory = "";

  before(async () => {
    await client.connect();
    await client.query("BEGIN");
    directory = await mkdtemp(path.join(tmpdir(), "reimport-"));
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

  it("applies a forward status, then leaves a second run unchanged", async () => {
    const source = "EXAMPLE: reimport forward";
    const first = await writeSheet(
      "forward-1.example.csv",
      row({ orderNo: "#9301", phone: "03009301001", status: "Confirmed" }),
    );
    await importOrders(first, source);
    const second = await writeSheet(
      "forward-2.example.csv",
      row({ orderNo: "#9301", phone: "03009301001", status: "Dispatched", courier: "M&P", cn: "564152690000301" }),
    );
    const applied = await importOrders(second, source, new Date("2027-01-02T10:00:00+05:00"));
    assert.equal(applied.report?.outcomes.applied, 1);
    assert.equal(applied.report?.outcomes.skipped_for_review, 0);
    const status = await client.query<{ status: string; sources: string }>(
      `SELECT o.status::text AS status, string_agg(h.change_source, ',' ORDER BY h.id) AS sources
       FROM orders o JOIN order_status_history h ON h.order_id = o.id
       WHERE o.order_no = '#9301'
       GROUP BY o.status`,
    );
    assert.equal(status.rows[0]?.status, "dispatched");
    assert.equal(status.rows[0]?.sources, "import,import");
    const again = await importOrders(second, source);
    assert.equal(again.rowsUnchanged, 1);
    assert.equal(again.report?.outcomes.applied, 0);
  });

  it("moves a delivered order to returned", async () => {
    const source = "EXAMPLE: reimport returned";
    const first = await writeSheet(
      "returned-1.example.csv",
      row({ orderNo: "#9302", phone: "03009301002", status: "Delivered", courier: "M&P", cn: "564152690000302" }),
    );
    await importOrders(first, source);
    await importShipments(first, `${source} / shipments`, source);
    const second = await writeSheet(
      "returned-2.example.csv",
      row({ orderNo: "#9302", phone: "03009301002", status: "Returned", courier: "M&P", cn: "564152690000302" }),
    );
    const applied = await importOrders(second, source, new Date("2027-01-03T10:00:00+05:00"));
    assert.equal(applied.report?.outcomes.applied, 1);
    const order = await client.query<{ status: string; returned: boolean }>(
      `SELECT status::text AS status, courier_returned_at IS NOT NULL AS returned FROM orders WHERE order_no = '#9302'`,
    );
    assert.equal(order.rows[0]?.status, "returned");
    assert.equal(order.rows[0]?.returned, true);
    const history = await client.query<{ to_status: string; change_source: string }>(
      `SELECT h.to_status::text AS to_status, h.change_source
       FROM order_status_history h JOIN orders o ON o.id = h.order_id
       WHERE o.order_no = '#9302' ORDER BY h.id`,
    );
    assert.deepEqual(
      history.rows.map((item) => item.to_status),
      ["delivered", "returned"],
    );
    assert.equal(history.rows[1]?.change_source, "import");
  });

  it("creates a shipment when a CN is added later, and corrects a CN on an import parcel", async () => {
    const source = "EXAMPLE: reimport cn";
    const shipSource = `${source} / shipments`;
    const first = await writeSheet(
      "cn-1.example.csv",
      row({ orderNo: "#9303", phone: "03009301003", status: "Dispatched" }),
    );
    await importOrders(first, source);
    await importShipments(first, shipSource, source);
    const added = await writeSheet(
      "cn-2.example.csv",
      row({ orderNo: "#9303", phone: "03009301003", status: "Dispatched", courier: "M&P", cn: "564152690000303" }),
    );
    await importOrders(added, source);
    const created = await importShipments(added, shipSource, source);
    assert.equal((created.report?.outcomes.applied ?? 0) + created.rowsImported >= 1, true);
    const cn = await client.query<{ cn: string }>(
      `SELECT s.cn FROM shipments s JOIN shipment_orders so ON so.shipment_id = s.id
       JOIN orders o ON o.id = so.order_id WHERE o.order_no = '#9303'`,
    );
    assert.equal(cn.rows[0]?.cn, "564152690000303");

    const corrected = await writeSheet(
      "cn-3.example.csv",
      row({ orderNo: "#9303", phone: "03009301003", status: "Dispatched", courier: "M&P", cn: "564152690000313" }),
    );
    await importOrders(corrected, source);
    const updated = await importShipments(corrected, shipSource, source);
    assert.equal(updated.report?.outcomes.applied, 1);
    const next = await client.query<{ cn: string }>(
      `SELECT s.cn FROM shipments s JOIN shipment_orders so ON so.shipment_id = s.id
       JOIN orders o ON o.id = so.order_id WHERE o.order_no = '#9303'`,
    );
    assert.equal(next.rows[0]?.cn, "564152690000313");
  });

  it("applies a COD edit before dispatch and keeps a review after dispatch", async () => {
    const source = "EXAMPLE: reimport cod";
    const first = await writeSheet(
      "cod-1.example.csv",
      row({ orderNo: "#9304", phone: "03009301004", status: "Confirmed", sale: "1500" }),
    );
    await importOrders(first, source);
    const before = await writeSheet(
      "cod-2.example.csv",
      row({ orderNo: "#9304", phone: "03009301004", status: "Confirmed", sale: "1800" }),
    );
    const applied = await importOrders(before, source);
    assert.equal(applied.report?.outcomes.applied, 1);
    const sale = await client.query<{ sale_amount: string }>(`SELECT sale_amount::text FROM orders WHERE order_no = '#9304'`);
    assert.equal(Number(sale.rows[0]?.sale_amount), 1800);

    const dispatched = await writeSheet(
      "cod-3.example.csv",
      row({
        orderNo: "#9304",
        phone: "03009301004",
        status: "Dispatched",
        sale: "1800",
        courier: "M&P",
        cn: "564152690000304",
      }),
    );
    await importOrders(dispatched, source);
    const after = await writeSheet(
      "cod-4.example.csv",
      row({
        orderNo: "#9304",
        phone: "03009301004",
        status: "Dispatched",
        sale: "2100",
        courier: "M&P",
        cn: "564152690000304",
      }),
    );
    const skipped = await importOrders(after, source);
    assert.equal(skipped.report?.outcomes.skipped_for_review, 1);
    const kept = await client.query<{ sale_amount: string }>(`SELECT sale_amount::text FROM orders WHERE order_no = '#9304'`);
    assert.equal(Number(kept.rows[0]?.sale_amount), 1800);
  });

  it("leaves a human-edited order alone", async () => {
    const source = "EXAMPLE: reimport human";
    const first = await writeSheet(
      "human-1.example.csv",
      row({ orderNo: "#9305", phone: "03009301005", status: "Placed" }),
    );
    await importOrders(first, source, new Date("2026-11-02T09:00:00+05:00"));
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const order = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9305'`);
    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [order.rows[0]?.id, actor.rows[0]?.id]);
    const second = await writeSheet(
      "human-2.example.csv",
      row({ orderNo: "#9305", phone: "03009301005", status: "Dispatched", sale: "1900" }),
    );
    const skipped = await importOrders(second, source);
    assert.equal(skipped.report?.outcomes.skipped_for_review, 1);
    assert.equal(skipped.report?.reviewRows[0]?.issueCodes.includes("human_edited"), true);
    const stored = await client.query<{ status: string; sale_amount: string }>(
      `SELECT status::text AS status, sale_amount::text FROM orders WHERE order_no = '#9305'`,
    );
    assert.equal(stored.rows[0]?.status, "confirmed");

    assert.equal(Number(stored.rows[0]?.sale_amount), 1500);
  });

  it("stamps imported delivered history from the order date and repairs a snapshot stamp", async () => {
    const source = "EXAMPLE: reimport dates";
    const file = await writeSheet(
      "dates-1.example.csv",
      row({ date: "2026-09-14", orderNo: "#9306", phone: "03009301006", status: "Delivered", courier: "M&P", cn: "564152690000306" }),
    );
    await importOrders(file, source, new Date("2027-01-01T08:00:00+05:00"));
    await importShipments(file, `${source} / shipments`, source, new Date("2027-01-01T08:00:00+05:00"));
    const stamped = await client.query<{ month: string }>(
      `SELECT to_char(h.changed_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM') AS month
       FROM order_status_history h JOIN orders o ON o.id = h.order_id
       WHERE o.order_no = '#9306' AND h.to_status = 'delivered'`,
    );
    assert.equal(stamped.rows[0]?.month, "2026-09");

    await client.query(`SELECT set_config('selection.import_date_repair', '1', true)`);
    await client.query(
      `UPDATE order_status_history AS h
       SET changed_at = timestamptz '2027-01-01 08:00:00+05'
       FROM orders AS o
       WHERE o.id = h.order_id AND o.order_no = '#9306'`,
    );
    await client.query(`SELECT set_config('selection.import_date_repair', '', true)`);
    await client.query(`SELECT apply_imported_history_dates()`);
    const repaired = await client.query<{ month: string; pnl_month: string }>(
      `SELECT to_char(h.changed_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM') AS month,
              to_char(e.month, 'YYYY-MM') AS pnl_month
       FROM orders o
       JOIN order_status_history h ON h.order_id = o.id AND h.to_status = 'delivered'
       JOIN pnl_order_events e ON e.order_id = o.id AND e.to_status = 'delivered'
       WHERE o.order_no = '#9306'`,
    );
    assert.equal(repaired.rows[0]?.month, "2026-09");
    assert.equal(repaired.rows[0]?.pnl_month, "2026-09");
  });

  it("uses the run date when a daily row newly becomes delivered", async () => {
    const source = "EXAMPLE: reimport daily delivered";
    const first = await writeSheet(
      "daily-1.example.csv",
      row({ date: "2026-10-02", orderNo: "#9307", phone: "03009301007", status: "Dispatched", courier: "M&P", cn: "564152690000307" }),
    );
    await importOrders(first, source);
    await importShipments(first, `${source} / shipments`, source);
    const second = await writeSheet(
      "daily-2.example.csv",
      row({ date: "2026-10-02", orderNo: "#9307", phone: "03009301007", status: "Delivered", courier: "M&P", cn: "564152690000307" }),
    );
    const runAt = new Date("2027-01-04T11:00:00+05:00");
    await importOrders(second, source, runAt);
    await importShipments(second, `${source} / shipments`, source, runAt);
    const delivered = await client.query<{ day: string }>(
      `SELECT to_char(h.changed_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS day
       FROM order_status_history h JOIN orders o ON o.id = h.order_id
       WHERE o.order_no = '#9307' AND h.to_status = 'delivered'`,
    );
    assert.equal(delivered.rows[0]?.day, "2027-01-04");
  });
});

describe("history date repair lock", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  it("lets another session insert status history while import dates are repaired", async () => {
    const repair = new Client({ connectionString: databaseUrl, application_name: "selection-date-repair" });
    const writer = new Client({ connectionString: databaseUrl, application_name: "selection-history-writer" });
    await repair.connect();
    await writer.connect();
    try {
      await repair.query("BEGIN");
      await repair.query(`SELECT set_config('selection.import_date_repair', '1', true)`);
      await repair.query(
        `UPDATE order_status_history
         SET changed_at = changed_at
         WHERE id = (SELECT id FROM order_status_history ORDER BY id LIMIT 1)`,
      );

      await writer.query("BEGIN");
      const inserted = await writer.query<{ id: string }>(
        `INSERT INTO orders (
           order_no, channel, ship_name, ship_phone, ship_city,
           order_date, status, sale_amount, payment_mode, notes
         ) VALUES (
           '#9399', 'manual', 'Lock Example', '03009399001', 'Lahore',
           DATE '2026-11-02', 'placed', 1000, 'cod', 'EXAMPLE: lock order'
         )
         RETURNING id::text AS id`,
      );
      const orderId = inserted.rows[0]?.id;
      assert.ok(orderId);
      await writer.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
         VALUES ($1::bigint, NULL, 'placed', 'import', 'EXAMPLE: concurrent history')`,
        [orderId],
      );
      await writer.query("ROLLBACK");
      await repair.query("ROLLBACK");
    } finally {
      await repair.end();
      await writer.end();
    }
  });
});
