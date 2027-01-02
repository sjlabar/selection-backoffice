import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { tryImportSavepoint } from "../src/lib/import-apply";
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
    assert.equal(updated.report?.outcomes.skipped_for_review, 1);
    const next = await client.query<{ cn: string }>(
      `SELECT s.cn FROM shipments s JOIN shipment_orders so ON so.shipment_id = s.id
       JOIN orders o ON o.id = so.order_id WHERE o.order_no = '#9303'`,
    );
    assert.equal(next.rows[0]?.cn, "564152690000303");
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

  it("does not lock a courier-delivered order when the sheet later says Delivered", async () => {
    const source = "EXAMPLE: reimport tracked delivered";
    const first = await writeSheet(
      "tracked-1.example.csv",
      row({ orderNo: "#9310", phone: "03009301010", status: "Dispatched", courier: "M&P", cn: "564152690000310" }),
    );
    await importOrders(first, source);
    await importShipments(first, `${source} / shipments`, source);
    const order = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9310'`);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
       VALUES ($1::bigint, 'dispatched', 'delivered', 'courier', 'EXAMPLE: tracking', now() + interval '1 minute')`,
      [order.rows[0]?.id],
    );
    await client.query(`SELECT set_config('selection.shipment_status_write', '1', true)`);
    await client.query(
      `UPDATE shipments AS s
       SET last_tracking_sync_at = now(), status = 'delivered', delivered_at = timestamptz '2026-12-30 16:00:00+05'
       FROM shipment_orders AS so
       WHERE so.shipment_id = s.id AND so.order_id = $1::bigint`,
      [order.rows[0]?.id],
    );
    await client.query(`SELECT set_config('selection.shipment_status_write', '', true)`);
    const second = await writeSheet(
      "tracked-2.example.csv",
      row({ orderNo: "#9310", phone: "03009301010", status: "Delivered", courier: "M&P", cn: "564152690000310" }),
    );
    const applied = await importOrders(second, source);
    assert.equal(applied.report?.outcomes.skipped_for_review, 0);
    assert.equal(applied.report?.outcomes.applied, 1);
    const stored = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9310'`);
    assert.equal(stored.rows[0]?.status, "delivered");
    const review = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM import_review_items
       WHERE source_name = $1 AND source_key = 'sheet_orders:#9310' AND status = 'open'`,
      [source],
    );
    assert.equal(review.rows[0]?.n, 0);
    const again = await importOrders(second, source);
    assert.equal(again.rowsUnchanged, 1);
  });

  it("accepts a sheet cost the order line already holds, and fills a missing cost", async () => {
    const source = "EXAMPLE: reimport cost";
    const header =
      "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Courier,CN/Tracking #,Status,Order Stage,Product Cost\n";
    const line = (cost: string) =>
      `2026-11-02,Shopify,#9311,Example,03009301011,SEL-9001A,1,1500,0,1500,COD,Pending,,,Delivered,Delivered,${cost}\n`;
    const firstPath = path.join(directory, "cost-1.example.csv");
    await writeFile(firstPath, header + line(""));
    await importOrders(firstPath, source);
    await client.query(
      `UPDATE order_lines AS ol
       SET unit_cost_snapshot = 2400
       FROM orders AS o
       WHERE o.id = ol.order_id AND o.order_no = '#9311'`,
    );
    const samePath = path.join(directory, "cost-2.example.csv");
    await writeFile(samePath, header + line("2400"));
    const same = await importOrders(samePath, source);
    assert.equal(same.report?.outcomes.skipped_for_review, 0);
    assert.equal(same.report?.outcomes.applied, 1);

    const fillSource = "EXAMPLE: reimport cost fill";
    const blankPath = path.join(directory, "cost-fill-1.example.csv");
    await writeFile(blankPath, header + line("").replace("#9311", "#9312").replace("03009301011", "03009301012"));
    await importOrders(blankPath, fillSource);
    const fillPath = path.join(directory, "cost-fill-2.example.csv");
    await writeFile(fillPath, header + line("2400").replace("#9311", "#9312").replace("03009301011", "03009301012"));
    const filled = await importOrders(fillPath, fillSource);
    assert.equal(filled.report?.outcomes.applied, 1);
    const cost = await client.query<{ unit_cost_snapshot: string }>(
      `SELECT ol.unit_cost_snapshot::text AS unit_cost_snapshot
       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
       WHERE o.order_no = '#9312'`,
    );
    assert.equal(Number(cost.rows[0]?.unit_cost_snapshot), 2400);
    const audit = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM audit_log AS a
       JOIN order_lines AS ol ON ol.id = a.row_id
       JOIN orders AS o ON o.id = ol.order_id
       WHERE o.order_no = '#9312' AND a.table_name = 'order_lines'`,
    );
    assert.equal(audit.rows[0]?.n, 1);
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

const MANUAL_HEADER =
  "Date,Source,Order #,Customer Name,Phone,City,Product,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Courier,CN/Tracking #,Status,Product Cost,Notes\n";

function manualRow(fields: {
  date?: string;
  orderNo: string;
  phone: string;
  courier?: string;
  cn?: string;
  status: string;
}): string {
  return `${fields.date ?? "2026-12-20"},WhatsApp,${fields.orderNo},Example,${fields.phone},Lahore,EXAMPLE,SEL-9001A,1,1500,0,1500,COD,Pending,${fields.courier ?? ""},${fields.cn ?? ""},${fields.status},1650,EXAMPLE: reimport history\n`;
}

describe("same-day re-import status history", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-reimport-history-test" });
  let directory = "";

  before(async () => {
    await client.connect();
    await client.query("BEGIN");
    directory = await mkdtemp(path.join(tmpdir(), "reimport-history-"));
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function writeOrders(name: string, body: string): Promise<string> {
    const filePath = path.join(directory, name);
    await writeFile(filePath, HEADER + body);
    return filePath;
  }

  async function writeManual(name: string, body: string): Promise<string> {
    const filePath = path.join(directory, name);
    await writeFile(filePath, MANUAL_HEADER + body);
    return filePath;
  }

  async function importOrders(
    filePath: string,
    sourceName: string,
    snapshot: Date,
    mode: "dry_run" | "apply" = "apply",
    kind: "orders" | "manual" = "orders",
  ) {
    return runOrderImport(client, {
      filePath,
      kind,
      mode,
      sourceName,
      example: true,
      snapshotTakenAt: snapshot,
      manageTransaction: false,
    });
  }

  async function historyFor(orderNo: string) {
    return client.query<{
      status: string;
      from_status: string | null;
      to_status: string;
      changed_at: string;
      change_source: string;
    }>(
      `SELECT o.status::text AS status,
              h.from_status::text AS from_status,
              h.to_status::text AS to_status,
              to_char(h.changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS changed_at,
              h.change_source
       FROM orders o
       JOIN order_status_history h ON h.order_id = o.id
       WHERE o.order_no = $1
       ORDER BY h.changed_at, h.id`,
      [orderNo],
    );
  }

  function assertChronological(rows: { changed_at: string; to_status: string; status: string }[], expected: string[]): void {
    assert.deepEqual(
      rows.map((item) => item.to_status),
      expected,
    );
    assert.equal(rows.at(-1)?.status, expected.at(-1));
    for (let i = 1; i < rows.length; i += 1) {
      const previous = rows[i - 1];
      const current = rows[i];
      assert.ok(previous && current);
      assert.equal(current.changed_at > previous.changed_at, true);
    }
  }

  it("applies Orders confirmed in the afternoon to delivered on a date-only snapshot the same day", async () => {
    const source = "EXAMPLE: orders afternoon delivered";
    const first = await writeOrders(
      "orders-afternoon-1.example.csv",
      row({ date: "2026-12-20", orderNo: "#9501", phone: "03009501001", status: "Confirmed" }),
    );
    await importOrders(first, source, new Date("2027-01-01T15:48:00+05:00"));
    const second = await writeOrders(
      "orders-afternoon-2.example.csv",
      row({
        date: "2026-12-20",
        orderNo: "#9501",
        phone: "03009501001",
        status: "Delivered",
        courier: "M&P",
        cn: "564152690000501",
      }),
    );
    const dry = await importOrders(second, source, new Date("2027-01-01T00:00:00+05:00"), "dry_run");
    assert.equal(dry.status, "finished");
    assert.equal(dry.report?.outcomes.applied, 1);
    assert.equal(dry.rowsError, 0);
    const still = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9501'`);
    assert.equal(still.rows[0]?.status, "confirmed");

    const applied = await importOrders(second, source, new Date("2027-01-01T00:00:00+05:00"));
    assert.equal(applied.status, "finished");
    assert.equal(applied.report?.outcomes.applied, 1);
    assert.equal(applied.rowsError, 0);
    const history = await historyFor("#9501");
    assert.equal(history.rows[0]?.status, "delivered");
    assertChronological(history.rows, ["confirmed", "dispatched", "delivered"]);
    assert.equal(history.rows.every((item) => item.change_source === "import"), true);

    await runShipmentImport(client, {
      filePath: second,
      kind: "orders",
      mode: "apply",
      sourceName: `${source} / shipments`,
      ordersSourceName: source,
      example: true,
      snapshotTakenAt: new Date("2027-01-01T00:00:00+05:00"),
      manageTransaction: false,
    });
    const pnl = await client.query<{ month: string }>(
      `SELECT to_char(e.month, 'YYYY-MM') AS month
       FROM pnl_order_events e
       JOIN orders o ON o.id = e.order_id
       WHERE o.order_no = '#9501' AND e.to_status = 'delivered'`,
    );
    assert.equal(pnl.rows[0]?.month, "2027-01");
  });

  it("applies Manual Orders confirmed in the afternoon to delivered on a date-only snapshot the same day", async () => {
    const source = "EXAMPLE: manual afternoon delivered";
    const first = await writeManual(
      "manual-afternoon-1.example.csv",
      manualRow({ orderNo: "M-9502", phone: "03009501002", status: "Pending" }),
    );
    await importOrders(first, source, new Date("2027-01-01T15:48:00+05:00"), "apply", "manual");
    const opened = await historyFor("M-9502");
    assert.equal(opened.rows[0]?.to_status, "confirmed");
    assert.equal(opened.rows[0]?.from_status, null);

    const second = await writeManual(
      "manual-afternoon-2.example.csv",
      manualRow({ orderNo: "M-9502", phone: "03009501002", status: "Delivered", courier: "M&P", cn: "564152690000502" }),
    );
    const dry = await importOrders(second, source, new Date("2027-01-01T00:00:00+05:00"), "dry_run", "manual");
    assert.equal(dry.status, "finished");
    assert.equal(dry.rowsError, 0);
    const still = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = 'M-9502'`);
    assert.equal(still.rows[0]?.status, "confirmed");

    const applied = await importOrders(second, source, new Date("2027-01-01T00:00:00+05:00"), "apply", "manual");
    assert.equal(applied.status, "finished");
    assert.equal(applied.report?.outcomes.applied, 1);
    const history = await historyFor("M-9502");
    assert.equal(history.rows[0]?.status, "delivered");
    assertChronological(history.rows, ["confirmed", "dispatched", "delivered"]);
  });

  it("walks Orders and Manual Orders confirmed to dispatched to delivered, then delivered to returned", async () => {
    const orderSource = "EXAMPLE: orders walk";
    const manualSource = "EXAMPLE: manual walk";
    const orderFirst = await writeOrders(
      "orders-walk-1.example.csv",
      row({ date: "2026-12-21", orderNo: "#9503", phone: "03009501003", status: "Confirmed" }),
    );
    const manualFirst = await writeManual(
      "manual-walk-1.example.csv",
      manualRow({ date: "2026-12-21", orderNo: "M-9504", phone: "03009501004", status: "Pending" }),
    );
    await importOrders(orderFirst, orderSource, new Date("2027-01-01T15:48:00+05:00"));
    await importOrders(manualFirst, manualSource, new Date("2027-01-01T15:48:00+05:00"), "apply", "manual");

    const orderDispatched = await writeOrders(
      "orders-walk-2.example.csv",
      row({
        date: "2026-12-21",
        orderNo: "#9503",
        phone: "03009501003",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000503",
      }),
    );
    const manualDispatched = await writeManual(
      "manual-walk-2.example.csv",
      manualRow({
        date: "2026-12-21",
        orderNo: "M-9504",
        phone: "03009501004",
        status: "Dispatched",
        courier: "M&P",
        cn: "564152690000504",
      }),
    );
    await importOrders(orderDispatched, orderSource, new Date("2027-01-01T00:00:00+05:00"));
    await importOrders(manualDispatched, manualSource, new Date("2027-01-01T00:00:00+05:00"), "apply", "manual");
    assertChronological((await historyFor("#9503")).rows, ["confirmed", "dispatched"]);
    assertChronological((await historyFor("M-9504")).rows, ["confirmed", "dispatched"]);

    const orderDelivered = await writeOrders(
      "orders-walk-3.example.csv",
      row({
        date: "2026-12-21",
        orderNo: "#9503",
        phone: "03009501003",
        status: "Delivered",
        courier: "M&P",
        cn: "564152690000503",
      }),
    );
    const manualDelivered = await writeManual(
      "manual-walk-3.example.csv",
      manualRow({
        date: "2026-12-21",
        orderNo: "M-9504",
        phone: "03009501004",
        status: "Delivered",
        courier: "M&P",
        cn: "564152690000504",
      }),
    );
    await importOrders(orderDelivered, orderSource, new Date("2027-01-01T18:00:00+05:00"));
    await importOrders(manualDelivered, manualSource, new Date("2027-01-01T18:00:00+05:00"), "apply", "manual");
    assertChronological((await historyFor("#9503")).rows, ["confirmed", "dispatched", "delivered"]);
    assertChronological((await historyFor("M-9504")).rows, ["confirmed", "dispatched", "delivered"]);

    const orderReturned = await writeOrders(
      "orders-walk-4.example.csv",
      row({
        date: "2026-12-21",
        orderNo: "#9503",
        phone: "03009501003",
        status: "Returned",
        courier: "M&P",
        cn: "564152690000503",
      }),
    );
    const manualReturned = await writeManual(
      "manual-walk-4.example.csv",
      manualRow({
        date: "2026-12-21",
        orderNo: "M-9504",
        phone: "03009501004",
        status: "Returned",
        courier: "M&P",
        cn: "564152690000504",
      }),
    );
    await importOrders(orderReturned, orderSource, new Date("2027-01-01T00:00:00+05:00"));
    await importOrders(manualReturned, manualSource, new Date("2027-01-01T00:00:00+05:00"), "apply", "manual");
    assertChronological((await historyFor("#9503")).rows, ["confirmed", "dispatched", "delivered", "returned"]);
    assertChronological((await historyFor("M-9504")).rows, ["confirmed", "dispatched", "delivered", "returned"]);
  });

  it("keeps a staff-confirmed order when the sheet later says delivered", async () => {
    const source = "EXAMPLE: staff stays";
    const first = await writeOrders(
      "staff-1.example.csv",
      row({ orderNo: "#9505", phone: "03009501005", status: "Placed" }),
    );
    await importOrders(first, source, new Date("2027-01-01T15:48:00+05:00"));
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const order = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9505'`);
    await client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [order.rows[0]?.id, actor.rows[0]?.id]);
    const second = await writeOrders(
      "staff-2.example.csv",
      row({ orderNo: "#9505", phone: "03009501005", status: "Delivered", courier: "M&P", cn: "564152690000505" }),
    );
    const skipped = await importOrders(second, source, new Date("2027-01-01T00:00:00+05:00"));
    assert.equal(skipped.report?.outcomes.skipped_for_review, 1);
    const stored = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9505'`);
    assert.equal(stored.rows[0]?.status, "confirmed");
  });

  it("rolls back one failing apply savepoint and leaves the next row writable", async () => {
    const failed = await tryImportSavepoint(client, "isolate_row", async () => {
      await client.query(
        `INSERT INTO orders (
           order_no, channel, ship_name, ship_phone, ship_city,
           order_date, status, sale_amount, payment_mode, notes
         ) VALUES (
           '#9506', 'manual', 'Isolate Example', '03009501006', 'Lahore',
           DATE '2026-12-20', 'placed', 1500, 'cod', 'EXAMPLE: isolate fail'
         )`,
      );
      throw new Error("forced apply failure for #9506");
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.error, /forced apply failure for #9506/);
    const missing = await client.query(`SELECT 1 FROM orders WHERE order_no = '#9506'`);
    assert.equal(missing.rowCount, 0);

    const kept = await tryImportSavepoint(client, "isolate_row", async () => {
      await client.query(
        `INSERT INTO orders (
           order_no, channel, ship_name, ship_phone, ship_city,
           order_date, status, sale_amount, payment_mode, notes
         ) VALUES (
           '#9507', 'manual', 'Isolate Example', '03009501007', 'Lahore',
           DATE '2026-12-20', 'placed', 1500, 'cod', 'EXAMPLE: isolate keep'
         )`,
      );
      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
         SELECT id, NULL, 'placed', 'import', 'EXAMPLE: isolate keep'
         FROM orders WHERE order_no = '#9507'`,
      );
    });
    assert.equal(kept.ok, true);
    const stored = await client.query<{ status: string }>(`SELECT status::text AS status FROM orders WHERE order_no = '#9507'`);
    assert.equal(stored.rows[0]?.status, "placed");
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
