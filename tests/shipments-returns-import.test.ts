import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  cnPatternWarns,
  historyShipmentStatus,
  mapCourierText,
  mapCourierTracking,
  normalizeReturnCn,
} from "../src/lib/courier-sheet";
import { mapOrderHeaders, orderRowsFromSheet, runOrderImport } from "../src/lib/import-orders";
import {
  parseShipmentImportArgs,
  planShipmentSheet,
  runShipmentImport,
  type ShipmentPlanExisting,
} from "../src/lib/import-shipments";
import {
  mapReturnHeaders,
  parseScanTimestamp,
  planReturnSheet,
  returnRowsFromSheet,
  returnsExampleFilePath,
  runReturnImport,
  type ReturnPlanExisting,
} from "../src/lib/import-returns";
loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const ORDERS_CSV = path.join(process.cwd(), "examples", "orders.example.csv");
const MANUAL_CSV = path.join(process.cwd(), "examples", "manual-orders.example.csv");
const RETURNS_CSV = returnsExampleFilePath();

function couriers(): ShipmentPlanExisting["couriersByCode"] {
  return new Map([
    ["mnp", { id: "1", code: "mnp", pattern: "^[0-9]{15}$", accounts: [{ id: "10", prefix: null }] }],
    [
      "leopards",
      {
        id: "2",
        code: "leopards",
        pattern: "^MX[0-9]{10}$",
        accounts: [
          { id: "20", prefix: "MX75" },
          { id: "21", prefix: "MX01" },
        ],
      },
    ],
    ["postex", { id: "3", code: "postex", pattern: "^[0-9]{14}$", accounts: [] }],
  ]);
}

function order(partial: {
  orderId?: string;
  orderNo?: string;
  status?: "placed" | "confirmed" | "dispatched" | "delivered" | "returned" | "cancelled";
  paymentMode?: "cod" | "bank_prepaid";
  courierReturned?: boolean;
  codAmount?: string;
  orderDate?: string;
}) {
  return {
    orderId: partial.orderId ?? "1",
    orderNo: partial.orderNo ?? "#9101",
    status: partial.status ?? "delivered",
    paymentMode: partial.paymentMode ?? "cod",
    courierReturned: partial.courierReturned ?? false,
    codAmount: partial.codAmount ?? "1000.00",
    orderDate: partial.orderDate ?? "2026-11-02",
  } as const;
}

describe("shipment and return sheet decisions", () => {
  it("maps courier spellings and keeps an unknown name off the list", () => {
    assert.deepEqual(mapCourierText("Postex"), { kind: "courier", code: "postex" });
    assert.deepEqual(mapCourierText("PostEx"), { kind: "courier", code: "postex" });
    assert.deepEqual(mapCourierText("M&P"), { kind: "courier", code: "mnp" });
    assert.deepEqual(mapCourierText("Sonic"), { kind: "courier", code: "trax" });
    assert.deepEqual(mapCourierText("Trax"), { kind: "courier", code: "trax" });
    assert.deepEqual(mapCourierText("Other"), { kind: "other" });
    assert.deepEqual(mapCourierText("Hand Delivered"), { kind: "hand" });
    assert.deepEqual(mapCourierText("DHL"), { kind: "unknown" });
    assert.deepEqual(mapCourierText(""), { kind: "blank" });
    assert.equal(mapCourierTracking("In Transit"), "in_transit");
    assert.equal(mapCourierTracking("Returned"), "returned");
    assert.equal(mapCourierTracking("Dispatched"), null);
    assert.equal(historyShipmentStatus({ orderStatus: "delivered", trackingRaw: "In Transit", courierReturned: false }), "delivered");
    assert.equal(historyShipmentStatus({ orderStatus: "dispatched", trackingRaw: "In Transit", courierReturned: false }), "in_transit");
    assert.equal(historyShipmentStatus({ orderStatus: "dispatched", trackingRaw: "Returned (courier)", courierReturned: true }), "returned");
    assert.equal(historyShipmentStatus({ orderStatus: "confirmed", trackingRaw: "Booked", courierReturned: false }), "booked");
    assert.equal(historyShipmentStatus({ orderStatus: "cancelled", trackingRaw: "Delivered", courierReturned: false }), "cancelled");
    assert.equal(cnPatternWarns("^[0-9]{15}$", "EXCN9101"), true);
    assert.equal(cnPatternWarns("^[0-9]{15}$", "564152690000186"), false);
    assert.equal(normalizeReturnCn("  excn9112.0 "), "EXCN9112");
    assert.equal(parseScanTimestamp("2026-12-05 16:20"), "2026-12-05T16:20:00+05:00");
    const dry = parseShipmentImportArgs(["--file", "examples/orders.example.csv"]);
    assert.equal(dry.ok && dry.args.mode, "dry_run");
    assert.equal(dry.ok && dry.args.kind, "orders");
    const manual = parseShipmentImportArgs(["--file", "examples/manual-orders.example.csv", "--kind", "manual", "--apply"]);
    assert.equal(manual.ok && manual.args.kind, "manual");
    assert.equal(manual.ok && manual.args.mode, "apply");
  });

  it("sends duplicate, Other, and a missing CN to review, and keeps a pattern warning on the parcel", () => {
    const headers = mapOrderHeaders([
      "Date",
      "Source",
      "Order #",
      "Phone",
      "SKU",
      "Qty",
      "Sale Amount",
      "Courier",
      "CN/Tracking #",
      "Status",
      "Order Stage",
    ]);
    assert.equal(headers.ok, true);
    if (!headers.ok) return;
    const rows = orderRowsFromSheet(
      [
        { sheetRow: 2, cells: rowCells("#9186", "M&P", "564152690000186", "Delivered", "Delivered") },
        { sheetRow: 3, cells: rowCells("#9187", "M&P", "564152690000186", "Delivered", "Delivered") },
        { sheetRow: 4, cells: rowCells("#9181", "Other", "564152690000181", "Delivered", "Delivered") },
        { sheetRow: 5, cells: rowCells("#9183", "M&P", "", "Dispatched", "Dispatched") },
        { sheetRow: 6, cells: rowCells("#9182", "", "564152690000182", "Cancelled", "Cancelled") },
        { sheetRow: 7, cells: rowCells("#9189", "", "", "Placed", "Placed") },
        { sheetRow: 8, cells: rowCells("#9101", "M&P", "EXCN9101", "In Transit", "Delivered") },
      ].map((row) => ({ sheetRow: row.sheetRow, cells: row.cells })),
      headers,
      "orders",
    );
    const existing: ShipmentPlanExisting = {
      kind: "orders",
      example: true,
      links: new Map(),
      ordersBySourceKey: new Map([
        ["sheet_orders:#9186", order({ orderId: "86", orderNo: "#9186", status: "delivered" })],
        ["sheet_orders:#9187", order({ orderId: "87", orderNo: "#9187", status: "delivered" })],
        ["sheet_orders:#9181", order({ orderId: "81", orderNo: "#9181", status: "delivered" })],
        ["sheet_orders:#9183", order({ orderId: "83", orderNo: "#9183", status: "dispatched" })],
        ["sheet_orders:#9182", order({ orderId: "82", orderNo: "#9182", status: "cancelled" })],
        ["sheet_orders:#9189", order({ orderId: "89", orderNo: "#9189", status: "placed" })],
        ["sheet_orders:#9101", order({ orderId: "1", orderNo: "#9101", status: "delivered" })],
      ]),
      couriersByCode: couriers(),
      takenCn: new Set(),
      ordersWithShipment: new Set(),
    };
    const planned = planShipmentSheet(rows, existing);
    assert.equal(planned[0]?.outcome, "imported");
    assert.equal(planned[0]?.status, "delivered");
    assert.equal(planned[0]?.accountId, "10");
    assert.deepEqual(planned[1]?.issueCodes, ["duplicate_cn"]);
    assert.equal(planned[1]?.flagReason, "duplicate_cn");
    assert.deepEqual(planned[2]?.issueCodes, ["unknown_courier"]);
    assert.equal(planned[2]?.outcome, "review");
    assert.deepEqual(planned[3]?.issueCodes, ["missing_cn"]);
    assert.deepEqual(planned[4]?.issueCodes, ["cn_without_courier"]);
    assert.equal(planned[5]?.outcome, "no_parcel");
    assert.equal(planned[6]?.outcome, "imported_with_flag");
    assert.ok(planned[6]?.issueCodes.includes("cn_pattern_warning"));
    assert.equal(planned[6]?.courierStatusRaw, "In Transit");
    assert.equal(planned[6]?.status, "delivered");
  });

  it("plans a matched scan, an unmatched scan, and does not receipt a second scan", () => {
    const headers = mapReturnHeaders(["Date/Time", "Batch ID", "CN", "Courier", "Order #", "Notes", "Raw Scan"]);
    assert.equal(headers.ok, true);
    if (!headers.ok) return;
    const rows = returnRowsFromSheet(
      [
        {
          sheetRow: 2,
          cells: {
            "Date/Time": "2026-12-05 16:20",
            "Batch ID": "R-EX-9101",
            CN: "EXCN9112",
            Courier: "PostEx",
            "Order #": "#9112",
            Notes: "EXAMPLE: matched",
            "Raw Scan": "EXCN9112",
          },
        },
        {
          sheetRow: 3,
          cells: {
            "Date/Time": "2026-12-05 16:23",
            "Batch ID": "R-EX-9101",
            CN: "646",
            Courier: "",
            "Order #": "",
            Notes: "Not found",
            "Raw Scan": "646",
          },
        },
        {
          sheetRow: 4,
          cells: {
            "Date/Time": "2026-12-05 16:25",
            "Batch ID": "R-EX-9101",
            CN: "EXCN9112",
            Courier: "PostEx",
            "Order #": "#9112",
            Notes: "EXAMPLE: again",
            "Raw Scan": "excn9112",
          },
        },
      ],
      headers,
    );
    const existing: ReturnPlanExisting = {
      links: new Map(),
      byCn: new Map([
        [
          "EXCN9112",
          [
            {
              id: "50",
              cn: "EXCN9112",
              courierId: "3",
              courierCode: "postex",
              hasReceipt: false,
              orderNos: ["#9112"],
              delivered: false,
              dispatched: true,
            },
          ],
        ],
      ]),
      couriersByCode: new Map([["postex", "3"]]),
      openQueue: new Set(),
    };
    const planned = planReturnSheet(rows, existing, "2026-12-05T00:00:00.000Z");
    assert.equal(planned[0]?.result, "matched");
    assert.equal(planned[0]?.createsReceipt, true);
    assert.equal(planned[0]?.marksReturned, true);
    assert.ok(planned[0]?.issueCodes.includes("return_condition_missing"));
    assert.equal(planned[1]?.result, "invalid_format");
    assert.equal(planned[1]?.queueReason, "incomplete_scan");
    assert.equal(planned[1]?.opensQueue, true);
    assert.equal(planned[2]?.result, "duplicate");
    assert.equal(planned[2]?.createsReceipt, false);
    assert.equal(planned[2]?.opensQueue, false);
  });
});

function rowCells(orderNo: string, courier: string, cn: string, status: string, stage: string): Record<string, string> {
  return {
    Date: "2026-11-20",
    Source: "Shopify",
    "Order #": orderNo,
    Phone: "03009101001",
    SKU: "SEL-9001A",
    Qty: "1",
    "Sale Amount": "1000",
    Courier: courier,
    "CN/Tracking #": cn,
    Status: status,
    "Order Stage": stage,
  };
}

describe("shipment and return import runs", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-shipments-import-test" });
  let directory = "";

  async function counts(): Promise<{
    shipments: number;
    movements: number;
    cnReview: number;
    loadsheets: number;
    couriers: number;
    syncs: number;
    runs: number;
    receipts: number;
    scans: number;
    orderHistory: number;
  }> {
    const result = await client.query<{
      shipments: number;
      movements: number;
      cn_review: number;
      loadsheets: number;
      couriers: number;
      syncs: number;
      runs: number;
      receipts: number;
      scans: number;
      order_history: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM shipments) AS shipments,
        (SELECT count(*)::int FROM stock_movements) AS movements,
        (SELECT count(*)::int FROM shipment_cn_review) AS cn_review,
        (SELECT count(*)::int FROM loadsheets) AS loadsheets,
        (SELECT count(*)::int FROM couriers) AS couriers,
        (SELECT count(*)::int FROM shopify_inventory_sync) AS syncs,
        (SELECT count(*)::int FROM import_runs) AS runs,
        (SELECT count(*)::int FROM return_receipts) AS receipts,
        (SELECT count(*)::int FROM return_scans) AS scans,
        (SELECT count(*)::int FROM order_status_history) AS order_history
    `);
    const row = result.rows[0];
    if (!row) throw new Error("count query returned no row");
    return {
      shipments: row.shipments,
      movements: row.movements,
      cnReview: row.cn_review,
      loadsheets: row.loadsheets,
      couriers: row.couriers,
      syncs: row.syncs,
      runs: row.runs,
      receipts: row.receipts,
      scans: row.scans,
      orderHistory: row.order_history,
    };
  }

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "selection-shipments-import-"));
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("does not hand over or post stock, and the SQL does not call those functions", async () => {
    const source = await client.query<{ proname: string; prosrc: string }>(
      `SELECT proname, prosrc FROM pg_proc WHERE proname IN ('import_history_shipment', 'import_history_return')`,
    );
    const shipmentFn = source.rows.find((row) => row.proname === "import_history_shipment");
    const returnFn = source.rows.find((row) => row.proname === "import_history_return");
    assert.ok(shipmentFn);
    assert.ok(returnFn);
    assert.doesNotMatch(shipmentFn.prosrc, /hand_over/);
    assert.doesNotMatch(shipmentFn.prosrc, /stock_movement/);
    assert.doesNotMatch(shipmentFn.prosrc, /sale_dispatch/);
    assert.doesNotMatch(returnFn.prosrc, /hand_over/);
    assert.doesNotMatch(returnFn.prosrc, /post_return_receipt/);
    assert.doesNotMatch(returnFn.prosrc, /stock_movement/);

    const before = await counts();
    const dry = await runShipmentImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "dry_run", manageTransaction: false });
    assert.equal(dry.status, "finished");
    assert.equal(dry.mode, "dry_run");
    assert.equal(dry.rowsRead, 16);
    const afterDry = await counts();
    assert.equal(afterDry.shipments, before.shipments);
    assert.equal(afterDry.movements, before.movements);
    assert.equal(afterDry.cnReview, before.cnReview);
    assert.equal(afterDry.runs, before.runs + 1);

    await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const applied = await runShipmentImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    assert.equal(applied.status, "finished");
    assert.equal(applied.rowsImported, 11);
    assert.equal(applied.rowsToReview, 16);
    assert.equal(applied.report?.checks.cn_pattern_warning, 11);
    assert.equal(applied.report?.checks.duplicate_cn, 1);
    assert.ok((applied.report?.checks.order_not_imported ?? 0) >= 1);
    const after = await counts();
    assert.equal(after.shipments, before.shipments + 11);
    assert.equal(after.movements, before.movements);
    assert.equal(after.loadsheets, before.loadsheets);
    assert.equal(after.couriers, before.couriers);
    assert.equal(after.syncs, before.syncs);
    assert.ok(after.cnReview > before.cnReview);

    const parcel = await client.query<{
      status: string;
      booking_source: string;
      cn_raw: string;
      courier_status_raw: string;
      loadsheet_id: string | null;
      code: string;
      account_no: string | null;
    }>(`
      SELECT s.status::text AS status, s.booking_source::text AS booking_source, s.cn_raw,
             s.courier_status_raw, s.loadsheet_id::text AS loadsheet_id, c.code, a.account_no
      FROM shipments AS s
      JOIN couriers AS c ON c.id = s.courier_id
      LEFT JOIN courier_accounts AS a ON a.id = s.courier_account_id
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9101'
    `);
    assert.equal(parcel.rows[0]?.status, "delivered");
    assert.equal(parcel.rows[0]?.booking_source, "import");
    assert.equal(parcel.rows[0]?.cn_raw, "EXCN9101");
    assert.equal(parcel.rows[0]?.courier_status_raw, "In Transit");
    assert.equal(parcel.rows[0]?.loadsheet_id, null);
    assert.equal(parcel.rows[0]?.code, "mnp");
    assert.equal(parcel.rows[0]?.account_no, "18A675");

    const returned = await client.query<{ status: string; flagged: boolean }>(`
      SELECT s.status::text AS status, o.courier_returned_at IS NOT NULL AS flagged
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9112'
    `);
    assert.equal(returned.rows[0]?.status, "returned");
    assert.equal(returned.rows[0]?.flagged, true);
    assert.equal(after.orderHistory, before.orderHistory + 11);

    const again = await runShipmentImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const afterAgain = await counts();
    assert.equal(again.rowsUnchanged, 16);
    assert.equal(again.rowsImported, 0);
    assert.equal(afterAgain.shipments, after.shipments);
    assert.equal(afterAgain.cnReview, after.cnReview);
    assert.equal(afterAgain.movements, before.movements);
  });

  it("flags manual duplicates against the orders parcels and does not create a courier", async () => {
    await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    await runShipmentImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    await runOrderImport(client, { filePath: MANUAL_CSV, kind: "manual", mode: "apply", manageTransaction: false });
    const before = await counts();
    const result = await runShipmentImport(client, { filePath: MANUAL_CSV, kind: "manual", mode: "apply", manageTransaction: false });
    assert.equal(result.status, "finished");
    assert.equal(result.rowsRead, 7);
    assert.equal(result.rowsImported, 4);
    assert.equal(result.report?.outcomes.no_parcel, 1);
    assert.equal(result.report?.checks.duplicate_cn, 1);
    const after = await counts();
    assert.equal(after.shipments, before.shipments + 4);
    assert.equal(after.movements, before.movements);
    assert.equal(after.couriers, before.couriers);
    const dup = await client.query<{ reason: string; notes: string }>(
      `SELECT reason, notes FROM shipment_cn_review WHERE cn = 'EXCN9101' AND reason = 'duplicate_cn'`,
    );
    assert.ok((dup.rowCount ?? 0) >= 1);
    assert.ok(dup.rows.every((row) => row.notes.startsWith("EXAMPLE:")));
  });

  it("reviews Other, a blank CN, and a duplicate, and writes prepaid and hand delivery without stock", async () => {
    const filePath = path.join(directory, "edge.example.csv");
    await writeFile(filePath, EDGE_CSV);
    const ordersSource = "EXAMPLE: edge orders";
    const orders = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName: ordersSource,
      example: true,
      manageTransaction: false,
    });
    assert.equal(orders.status, "finished");
    assert.equal(orders.rowsImported, 9);
    const before = await counts();
    const result = await runShipmentImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName: "EXAMPLE: edge shipments",
      ordersSourceName: ordersSource,
      example: true,
      manageTransaction: false,
    });
    assert.equal(result.status, "finished");
    assert.equal(result.report?.checks.unknown_courier, 1);
    assert.equal(result.report?.checks.cn_without_courier, 1);
    assert.equal(result.report?.checks.missing_cn, 1);
    assert.equal(result.report?.checks.duplicate_cn, 1);
    assert.equal(result.report?.outcomes.no_parcel, 1);
    const after = await counts();
    assert.equal(after.couriers, before.couriers);
    assert.equal(after.movements, before.movements);
    assert.equal(after.loadsheets, before.loadsheets);

    const pending = await client.query<{ cn_pending: boolean; status: string; cn: string | null; booking_source: string }>(`
      SELECT s.cn_pending, s.status::text AS status, s.cn, s.booking_source::text AS booking_source
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9184'
    `);
    assert.equal(pending.rows[0]?.cn_pending, true);
    assert.equal(pending.rows[0]?.cn, null);
    assert.equal(pending.rows[0]?.status, "picked_up");
    assert.equal(pending.rows[0]?.booking_source, "import");

    const hand = await client.query<{ method: string; note: string; cn: string | null; courier_id: string | null; status: string }>(`
      SELECT s.delivery_method::text AS method, s.hand_delivered_note AS note, s.cn, s.courier_id::text AS courier_id, s.status::text AS status
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9185'
    `);
    assert.equal(hand.rows[0]?.method, "hand_delivered");
    assert.match(hand.rows[0]?.note ?? "", /EXAMPLE:/);
    assert.equal(hand.rows[0]?.cn, null);
    assert.equal(hand.rows[0]?.courier_id, null);
    assert.equal(hand.rows[0]?.status, "delivered");

    const clean = await client.query<{ cn_raw: string; status: string; raw: string }>(`
      SELECT s.cn_raw, s.status::text AS status, s.courier_status_raw AS raw
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9186'
    `);
    assert.equal(clean.rows[0]?.cn_raw, "564152690000186");
    assert.equal(clean.rows[0]?.status, "delivered");
    assert.equal(clean.rows[0]?.raw, "Delivered");

    const transit = await client.query<{ status: string; code: string; raw: string }>(`
      SELECT s.status::text AS status, c.code, s.courier_status_raw AS raw
      FROM shipments AS s
      JOIN couriers AS c ON c.id = s.courier_id
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id
      WHERE o.order_no = '#9190'
    `);
    assert.equal(transit.rows[0]?.status, "in_transit");
    assert.equal(transit.rows[0]?.code, "postex");
    assert.equal(transit.rows[0]?.raw, "In Transit");

    const noSecond = await client.query(
      `SELECT 1 FROM shipment_orders AS so JOIN orders AS o ON o.id = so.order_id WHERE o.order_no = '#9187'`,
    );
    assert.equal(noSecond.rowCount, 0);
    const otherCourier = await client.query(`SELECT 1 FROM couriers WHERE lower(name) = 'other' OR code = 'other'`);
    assert.equal(otherCourier.rowCount, 0);

    const waiting = await client.query<{ cn: string }>(
      `SELECT cn FROM returns_courier_returned_not_received WHERE cn = '564152690000188'`,
    );
    assert.equal(waiting.rows[0]?.cn, "564152690000188");
    const receipt = await client.query(
      `SELECT 1 FROM return_receipts AS r JOIN shipments AS s ON s.id = r.shipment_id WHERE s.cn = '564152690000188'`,
    );
    assert.equal(receipt.rowCount, 0);

    const changedPath = path.join(directory, "edge-changed.example.csv");
    await writeFile(changedPath, EDGE_CSV.replace("EXAMPLE: real pattern", "EXAMPLE: real pattern edited"));
    const changed = await runShipmentImport(client, {
      filePath: changedPath,
      kind: "orders",
      mode: "apply",
      sourceName: "EXAMPLE: edge shipments",
      ordersSourceName: ordersSource,
      example: true,
      manageTransaction: false,
    });
    assert.equal(changed.rowsChanged, 0);
    assert.equal(changed.report?.outcomes.applied, 1);
    const still = await client.query<{ cn: string }>(
      `SELECT s.cn FROM shipments AS s
       JOIN shipment_orders AS so ON so.shipment_id = s.id
       JOIN orders AS o ON o.id = so.order_id
       WHERE o.order_no = '#9186'`,
    );
    assert.equal(still.rows[0]?.cn, "564152690000186");
    assert.equal((await counts()).movements, before.movements);
  });

  it("imports matched scans without stock and leaves an unscanned return on the not-received list", async () => {
    const before = await counts();
    await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    await runShipmentImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const seeded = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM return_receipts AS r JOIN shipments AS s ON s.id = r.shipment_id WHERE s.cn = '564152690000002'`,
    );
    assert.equal(seeded.rows[0]?.n, 0);

    const dry = await runReturnImport(client, { filePath: RETURNS_CSV, mode: "dry_run", manageTransaction: false });
    assert.equal(dry.status, "finished");
    assert.equal(dry.rowsRead, 6);
    assert.equal(dry.report?.totals.receipts_would_import, 3);
    assert.equal(dry.report?.totals.queue_would_open, 2);
    assert.equal((await counts()).receipts, before.receipts);

    const applied = await runReturnImport(client, { filePath: RETURNS_CSV, mode: "apply", manageTransaction: false });
    assert.equal(applied.status, "finished");
    assert.equal(applied.rowsImported, 6);
    assert.equal(applied.report?.checks.return_condition_missing, 3);
    assert.equal(applied.report?.checks.incomplete_scan, 1);
    assert.equal(applied.report?.checks.return_not_found, 1);
    assert.equal(applied.report?.checks.duplicate_scan, 1);
    assert.equal(applied.report?.checks.delivered_conflict, 1);
    const after = await counts();
    assert.equal(after.receipts, before.receipts + 3);
    assert.equal(after.movements, before.movements);
    assert.equal(after.syncs, before.syncs);

    const lines = await client.query<{ pending: boolean; sellable: number; movement: string | null; note: string }>(`
      SELECT l.condition_pending AS pending, l.qty_sellable AS sellable, l.stock_movement_id::text AS movement, r.reason_note AS note
      FROM return_receipt_lines AS l
      JOIN return_receipts AS r ON r.id = l.receipt_id
      JOIN shipments AS s ON s.id = r.shipment_id
      WHERE s.cn = 'EXCN9102'
    `);
    assert.equal(lines.rowCount, 2);
    assert.ok(lines.rows.every((row) => row.pending && row.sellable === 0 && row.movement === null));
    assert.ok(lines.rows[0]?.note.startsWith("EXAMPLE:"));

    const delivered = await client.query<{ status: string; conflict: boolean }>(`
      SELECT o.status::text AS status, r.status_conflict AS conflict
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      JOIN return_receipts AS r ON r.shipment_id = s.id AND r.status = 'received'
      WHERE o.order_no = '#9101'
    `);
    assert.equal(delivered.rows[0]?.status, "delivered");
    assert.equal(delivered.rows[0]?.conflict, true);

    const marked = await client.query<{ status: string; source: string; ship: string }>(`
      SELECT o.status::text AS status, h.change_source AS source, s.status::text AS ship
      FROM orders AS o
      JOIN order_status_history AS h ON h.order_id = o.id AND h.to_status = 'returned' AND h.from_status = 'dispatched'
      JOIN shipment_orders AS so ON so.order_id = o.id
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE o.order_no = '#9102'
    `);
    assert.equal(marked.rows[0]?.status, "returned");
    assert.equal(marked.rows[0]?.source, "import");
    assert.equal(marked.rows[0]?.ship, "returned");

    const queue = await client.query<{ cn_norm: string; reason: string }>(
      `SELECT cn_norm, reason::text AS reason FROM return_not_found_queue WHERE cn_norm IN ('646', 'EXCN999901') ORDER BY cn_norm`,
    );
    assert.deepEqual(queue.rows, [
      { cn_norm: "646", reason: "incomplete_scan" },
      { cn_norm: "EXCN999901", reason: "no_shipment_for_cn" },
    ]);
    const scans = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM return_scans WHERE cn_norm = 'EXCN9112'`,
    );
    assert.equal(scans.rows[0]?.n, 2);
    const receipts = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM return_receipts AS r JOIN shipments AS s ON s.id = r.shipment_id WHERE s.cn = 'EXCN9112' AND r.status = 'received'`,
    );
    assert.equal(receipts.rows[0]?.n, 1);

    const stillWaiting = await client.query(
      `SELECT 1 FROM returns_courier_returned_not_received WHERE cn = '564152690000002'`,
    );
    assert.equal(stillWaiting.rowCount, 1);
    assert.equal(
      (await client.query(`SELECT 1 FROM return_receipts AS r JOIN shipments AS s ON s.id = r.shipment_id WHERE s.cn = '564152690000002'`)).rowCount,
      0,
    );

    const closed = await client.query<{ status: string; notes: string }>(
      `SELECT status::text AS status, notes FROM return_batches WHERE batch_no = 'R-EX-9101'`,
    );
    assert.equal(closed.rows[0]?.status, "closed");
    assert.match(closed.rows[0]?.notes ?? "", /EXAMPLE:/);

    const again = await runReturnImport(client, { filePath: RETURNS_CSV, mode: "apply", manageTransaction: false });
    const afterAgain = await counts();
    assert.equal(again.rowsUnchanged, 6);
    assert.equal(again.rowsImported, 0);
    assert.equal(afterAgain.receipts, after.receipts);
    assert.equal(afterAgain.scans, after.scans);
    assert.equal(afterAgain.movements, before.movements);
  });
});

const EDGE_CSV = `Date,Source,Order #,Customer Name,Phone,City,SKU,Qty,Sale Amount,COD Amount,Payment Mode,Courier,CN/Tracking #,Status,Order Stage,Notes
2026-11-20,Shopify,#9181,Other Example,03009101801,Lahore,SEL-9001A,1,1000,1000,COD,Other,564152690000181,Delivered,Delivered,EXAMPLE: other courier
2026-11-20,Shopify,#9182,No Courier,03009101802,Lahore,SEL-9001A,1,1000,1000,COD,,564152690000182,Cancelled,Cancelled,EXAMPLE: cn without courier
2026-11-20,Shopify,#9183,Missing Cn,03009101803,Lahore,SEL-9001A,1,1000,1000,COD,M&P,,Dispatched,Dispatched,EXAMPLE: dispatched without cn
2026-11-20,Shopify,#9184,Prepaid Pending,03009101804,Lahore,SEL-9001A,1,1000,0,Bank prepaid,M&P,,Dispatched,Dispatched,EXAMPLE: prepaid cn pending
2026-11-20,Shopify,#9185,Hand Example,03009101805,Lahore,SEL-9001A,1,1000,1000,COD,Hand Delivered,,Delivered,Delivered,EXAMPLE: hand delivered by the shop
2026-11-20,Shopify,#9186,Pattern Ok,03009101806,Lahore,SEL-9001A,1,1000,1000,COD,M&P,564152690000186,Delivered,Delivered,EXAMPLE: real pattern
2026-11-20,Shopify,#9187,Dup Cn,03009101807,Lahore,SEL-9001A,1,1000,1000,COD,M&P,564152690000186,Delivered,Delivered,EXAMPLE: duplicate cn
2026-11-20,Shopify,#9188,Old Return,03009101808,Lahore,SEL-9001A,1,1000,1000,COD,M&P,564152690000188,Returned,Returned,EXAMPLE: returned with no scan
2026-11-20,Shopify,#9189,Not Sent,03009101809,Lahore,SEL-9001A,1,1000,1000,COD,,,Placed,Placed,EXAMPLE: no parcel yet
2026-11-20,Shopify,#9190,Postex Spelling,03009101810,Lahore,SEL-9001A,1,1000,1000,COD,Postex,21623000000190,In Transit,Dispatched,EXAMPLE: postex spelling
`;
