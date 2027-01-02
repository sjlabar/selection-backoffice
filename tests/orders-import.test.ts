import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { parseSkuImportArgs } from "../src/lib/import-run";
import {
  mapOrderHeaders,
  ordersExampleFilePath,
  planOrderSheet,
  runOrderImport,
  type OrderPlanExisting,
  type OrderSheetRow,
  type OrderStatusMaps,
} from "../src/lib/import-orders";
import { normalizeSkuText } from "../src/lib/sku";
import {
  formatManualOrderNo,
  mapOrderChannel,
  mapPaymentMode,
  mapSheetOrderStatus,
  mapSheetPaymentStatus,
  parseOldBusiness,
  parseSheetDate,
  splitSheetNotes,
} from "../src/lib/sheet-status";
import { normalizePkPhone } from "../src/lib/phone";
loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const ORDERS_CSV = ordersExampleFilePath();
const MANUAL_CSV = path.join(process.cwd(), "examples", "manual-orders.example.csv");

const ORDER_STATUSES = [
  "Placed",
  "Confirmed",
  "Booked",
  "Pending",
  "Dispatched",
  "Fulfilled",
  "In Transit",
  "Delivered",
  "Returned",
  "Returned (RTO)",
  "RTO",
  "Cancelled",
  "Canceled",
  "Cancelled (formal cancelledAt)",
  "Cancelled (Merged)",
  "Remitted",
  "Cancel Pending (tag)",
  "Cancel Pending",
  "Returned (courier)",
  "Mystery",
  "",
];

const PAYMENT_STATUSES = ["Pending", "Paid", "Remitted", "Later", ""];

function sheetRow(partial: Partial<OrderSheetRow> & Pick<OrderSheetRow, "sheetRow">): OrderSheetRow {
  const row: OrderSheetRow = {
    cells: {},
    orderNo: "#9101",
    channelRaw: "Shopify",
    name: "Example",
    phoneRaw: "03009101001",
    city: "Lahore",
    product: "EXAMPLE",
    skuRaw: "SEL-9001A",
    qtyRaw: "1",
    saleRaw: "1000",
    advanceRaw: "0",
    codRaw: "1000",
    paymentModeRaw: "COD",
    paymentReceivedRaw: "Pending",
    shopifyStatus: "",
    courier: "M&P",
    cn: "",
    statusRaw: "Delivered",
    secondaryStatusRaw: "",
    stageSource: "sheet",
    productCostRaw: "",
    notesRaw: "EXAMPLE: note",
    oldBusinessRaw: null,
    shopifyOrderIdRaw: "",
    dateRaw: "2026-11-02",
    ...partial,
  };
  if (Object.keys(row.cells).length === 0) {
    row.cells = {
      Date: row.dateRaw,
      "Order #": row.orderNo,
      Phone: row.phoneRaw,
      SKU: row.skuRaw,
      "Sale Amount": row.saleRaw,
      "Order Stage": row.statusRaw,
      "Old Business": row.oldBusinessRaw ?? "",
    };
  }
  return row;
}

function mapsFor(rows: OrderSheetRow[]): OrderStatusMaps {
  const orderStatus = new Map<string, string | null>();
  const paymentStatus = new Map<string, string | null>();
  for (const row of rows) {
    orderStatus.set(row.statusRaw, mapSheetOrderStatus(row.statusRaw));
    orderStatus.set(row.secondaryStatusRaw, mapSheetOrderStatus(row.secondaryStatusRaw));
    paymentStatus.set(row.paymentReceivedRaw, mapSheetPaymentStatus(row.paymentReceivedRaw));
  }
  return { orderStatus, paymentStatus };
}

function existing(partial: Partial<OrderPlanExisting> = {}): OrderPlanExisting {
  return {
    kind: "orders",
    example: true,
    links: new Map(),
    linkedOrderNos: new Map(),
    ordersByNo: new Set(),
    ordersByShopifyId: new Set(),
    ordersByExternalRef: new Set(),
    unlinkedShopifyByNo: new Map(),
    unlinkedShopifyById: new Map(),
    skuByCode: new Map([["SEL-9001A", "1"]]),
    skuByAlias: new Map([[normalizeSkuText("sel 9001 a"), "1"]]),
    heldCns: new Set(),
    ownParcels: new Map(),
    nextManualNo: 9005,
    takenOrderNos: new Set(["M-9004"]),
    ...partial,
  };
}

function plan(rows: OrderSheetRow[], state: OrderPlanExisting = existing()) {
  return planOrderSheet(rows, state, mapsFor(rows));
}

describe("order sheet decisions", () => {
  it("parses dates, notes, and the old-business flag without using the date", () => {
    assert.equal(parseSheetDate("2026-08-01"), "2026-08-01");
    assert.equal(parseSheetDate("01/08/2026"), "2026-08-01");
    assert.equal(parseSheetDate("2 Aug 2026"), "2026-08-02");
    const serial = Math.round((Date.UTC(2026, 10, 2) - Date.UTC(1899, 11, 30)) / 86_400_000);
    assert.equal(parseSheetDate(String(serial)), "2026-11-02");
    assert.equal(parseSheetDate("not a date"), null);
    assert.equal(parseOldBusiness(null), false);
    assert.equal(parseOldBusiness("no"), false);
    assert.equal(parseOldBusiness("yes"), true);
    assert.equal(parseOldBusiness("Pre-19 Aug (Old Business)"), true);
    const notes = splitSheetNotes("SKU missing | Msg: EXAMPLEMSG9201 | Address: EXAMPLE: House 9");
    assert.equal(notes.externalRef, "EXAMPLEMSG9201");
    assert.equal(notes.address, "EXAMPLE: House 9");
    assert.equal(notes.notes, "SKU missing");
    assert.equal(formatManualOrderNo(9005), "M-009005");
  });

  it("does not mark a pre-19 Aug date as old business unless the column says so", () => {
    const before = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9108", dateRaw: "2026-08-01", oldBusinessRaw: "no" }),
    ]);
    assert.equal(before[0]?.outcome, "imported");
    assert.equal(before[0]?.isOldBusiness, false);
    const flagged = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9107", dateRaw: "2026-11-20", oldBusinessRaw: "yes" }),
    ]);
    assert.equal(flagged[0]?.isOldBusiness, true);
    assert.equal(flagged[0]?.outcome, "imported");
  });

  it("sends a blank order number and a duplicate order number to review, and keeps a bad phone with a flag", () => {
    const rows = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9101", phoneRaw: "03009101001" }),
      sheetRow({ sheetRow: 3, orderNo: "#9106", phoneRaw: "12345" }),
      sheetRow({ sheetRow: 4, orderNo: "", phoneRaw: "03009101016" }),
      sheetRow({ sheetRow: 5, orderNo: "#9101", phoneRaw: "03009101009" }),
    ]);
    assert.equal(rows[0]?.outcome, "imported");
    assert.equal(rows[0]?.sourceKey, "sheet_orders:#9101");
    assert.equal(rows[1]?.outcome, "imported_with_flag");
    assert.deepEqual(rows[1]?.issueCodes, ["phone_not_normalisable"]);
    assert.equal(rows[1]?.phoneNorm, null);
    assert.equal(rows[1]?.phoneRaw, "12345");
    assert.ok(rows[1]?.detail);
    assert.deepEqual(rows[2]?.issueCodes, ["order_no_missing"]);
    assert.equal(rows[2]?.sourceKey, "sheet_orders:r4");
    assert.deepEqual(rows[3]?.issueCodes, ["duplicate_order_in_file"]);
    assert.equal(rows[3]?.outcome, "review");
  });

  it("keeps an unmatched SKU on the line and does not treat it as a new SKU", () => {
    const rows = plan([
      sheetRow({
        sheetRow: 2,
        orderNo: "#9102",
        skuRaw: "SEL-9002B-1, SEL-1001A-2",
        qtyRaw: "1, 1",
        saleRaw: "6400",
        codRaw: "6400",
      }),
    ]);
    assert.equal(rows[0]?.outcome, "imported_with_flag");
    assert.equal(rows[0]?.lines.length, 2);
    assert.equal(rows[0]?.lines[0]?.skuId, null);
    assert.equal(rows[0]?.lines[0]?.queueReason, "not_in_sku_master");
    assert.equal(rows[0]?.lines[1]?.skuTextRaw, "EXAMPLE: SEL-1001A-2");
    assert.equal(rows[0]?.lines[1]?.skuId, null);
    assert.ok(rows[0]?.issueCodes.includes("sku_not_in_master"));
  });

  it("resolves an alias and maps Booked to confirmed with a flag on manual orders", () => {
    const row = sheetRow({
      sheetRow: 2,
      orderNo: "",
      channelRaw: "WhatsApp",
      skuRaw: "sel 9001 a",
      statusRaw: "Booked",
      notesRaw: "Msg: EXAMPLEMSG1 | Address: EXAMPLE: House 9",
      cells: {
        Date: "2026-11-12",
        Source: "WhatsApp",
        "Order #": "",
        SKU: "sel 9001 a",
        Status: "Booked",
        Notes: "Msg: EXAMPLEMSG1 | Address: EXAMPLE: House 9",
      },
    });
    const planned = plan([row], existing({ kind: "manual" }));
    assert.equal(planned[0]?.sourceKey, "sheet_manual:r2");
    assert.equal(planned[0]?.orderNo, "M-009005");
    assert.equal(planned[0]?.channel, "whatsapp");
    assert.equal(planned[0]?.status, "confirmed");
    assert.equal(planned[0]?.externalRef, "EXAMPLEMSG1");
    assert.equal(planned[0]?.shipAddress, "EXAMPLE: House 9");
    assert.equal(planned[0]?.lines[0]?.skuId, "1");
    assert.ok(planned[0]?.issueCodes.includes("status_booked_or_pending"));
  });

  it("treats the same CN on a later row as a duplicate parcel and does not import it", () => {
    const rows = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9101", cn: "EXCN9101" }),
      sheetRow({ sheetRow: 3, orderNo: "#9111", cn: "'excn9101" }),
    ]);
    assert.equal(rows[0]?.outcome, "imported");
    assert.equal(rows[1]?.outcome, "review");
    assert.deepEqual(rows[1]?.issueCodes, ["duplicate_order_row"]);
    const held = plan([sheetRow({ sheetRow: 2, orderNo: "#9201", cn: "EXCN9101" })], existing({ heldCns: new Set(["EXCN9101"]) }));
    assert.deepEqual(held[0]?.issueCodes, ["duplicate_order_row"]);
  });

  it("matches an existing Shopify order id and leaves a changed row for review", () => {
    const already = plan(
      [sheetRow({ sheetRow: 2, orderNo: "#9199", shopifyOrderIdRaw: "9101001" })],
      existing({ ordersByShopifyId: new Set(["9101001"]) }),
    );
    assert.deepEqual(already[0]?.issueCodes, ["order_already_exists"]);
    const adopted = plan(
      [sheetRow({ sheetRow: 2, orderNo: "#9199", shopifyOrderIdRaw: "9101001", statusRaw: "Confirmed" })],
      existing({
        ordersByShopifyId: new Set(["9101001"]),
        ordersByNo: new Set(["#9199"]),
        unlinkedShopifyById: new Map([["9101001", "77"]]),
        unlinkedShopifyByNo: new Map([["#9199", "77"]]),
      }),
    );
    assert.equal(adopted[0]?.outcome, "changed");
    assert.equal(adopted[0]?.adoptShopifyOrder, true);
    assert.equal(adopted[0]?.adoptOrderId, "77");
    assert.deepEqual(adopted[0]?.issueCodes, ["changed_since_last_import"]);
    const first = plan([sheetRow({ sheetRow: 2, orderNo: "#9101", saleRaw: "1000" })]);
    const changed = plan([sheetRow({ sheetRow: 2, orderNo: "#9101", saleRaw: "1800" })], existing({
      links: new Map([["sheet_orders:#9101", first[0]?.contentSha256 ?? ""]]),
      linkedOrderNos: new Map([["sheet_orders:#9101", "#9101"]]),
    }));
    assert.equal(changed[0]?.outcome, "changed");
    assert.deepEqual(changed[0]?.issueCodes, ["changed_since_last_import"]);
    const same = plan([sheetRow({ sheetRow: 2, orderNo: "#9101", saleRaw: "1000" })], existing({
      links: new Map([["sheet_orders:#9101", first[0]?.contentSha256 ?? ""]]),
      linkedOrderNos: new Map([["sheet_orders:#9101", "#9101"]]),
    }));
    assert.equal(same[0]?.outcome, "unchanged");
  });

  it("stores Remitted as delivered plus payment remitted, and Cancel Pending as a flag", () => {
    const remitted = plan([
      sheetRow({
        sheetRow: 2,
        orderNo: "#9108",
        statusRaw: "Remitted",
        paymentModeRaw: "Bank prepaid",
        paymentReceivedRaw: "Pending",
        codRaw: "0",
        saleRaw: "2200",
      }),
    ]);
    assert.equal(remitted[0]?.status, "delivered");
    assert.equal(remitted[0]?.paymentStatus, "remitted");
    assert.equal(remitted[0]?.computedCod, "0.00");
    const pending = plan([
      sheetRow({
        sheetRow: 2,
        orderNo: "#9109",
        statusRaw: "Cancel Pending (tag)",
        secondaryStatusRaw: "Dispatched",
      }),
    ]);
    assert.equal(pending[0]?.status, "dispatched");
    assert.equal(pending[0]?.cancelPending, true);
    assert.equal(pending[0]?.outcome, "imported");
    const courier = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9112", statusRaw: "Returned (courier)", dateRaw: "2026-11-13" }),
    ]);
    assert.equal(courier[0]?.status, "dispatched");
    assert.equal(courier[0]?.courierReturnedAt, "2026-11-13T00:00:00+05:00");
  });

  it("maps WhatsApp Retail, WhatsApp Reseller, Bank Deposit, Non-COD, and Replacement", () => {
    assert.equal(mapOrderChannel("WhatsApp Retail"), "whatsapp");
    assert.equal(mapOrderChannel("  whatsapp   retail "), "whatsapp");
    assert.equal(mapOrderChannel("WhatsApp Reseller"), "reseller");
    assert.equal(mapOrderChannel("WHATSAPP-RESELLER"), "reseller");
    assert.deepEqual(mapPaymentMode("Bank Deposit"), { mode: "bank_prepaid", blank: false, replacement: false });
    assert.deepEqual(mapPaymentMode("Non-COD"), { mode: "bank_prepaid", blank: false, replacement: false });
    assert.deepEqual(mapPaymentMode("non cod"), { mode: "bank_prepaid", blank: false, replacement: false });
    assert.deepEqual(mapPaymentMode("Replacement"), { mode: "bank_prepaid", blank: false, replacement: true });
    const retail = plan(
      [sheetRow({ sheetRow: 2, orderNo: "", channelRaw: "WhatsApp Retail", paymentModeRaw: "Non-COD", saleRaw: "1500", codRaw: "0" })],
      existing({ kind: "manual" }),
    );
    assert.equal(retail[0]?.channel, "whatsapp");
    assert.equal(retail[0]?.paymentMode, "bank_prepaid");
    assert.equal(retail[0]?.computedCod, "0.00");
    const reseller = plan(
      [sheetRow({ sheetRow: 2, orderNo: "", channelRaw: "WhatsApp Reseller", paymentModeRaw: "Replacement", saleRaw: "", codRaw: "0" })],
      existing({ kind: "manual" }),
    );
    assert.equal(reseller[0]?.channel, "reseller");
    assert.equal(reseller[0]?.saleAmount, "0.00");
    assert.equal(reseller[0]?.replacement, true);
    assert.equal(reseller[0]?.originalOrderNo, null);
    assert.ok(reseller[0]?.issueCodes.includes("replacement_parcel"));
    const linked = plan(
      [sheetRow({ sheetRow: 2, orderNo: "#9308", paymentModeRaw: "Replacement", saleRaw: "", codRaw: "0", notesRaw: "Exchange #11126" })],
    );
    assert.equal(linked[0]?.originalOrderNo, "#11126");
    const unclear = plan(
      [sheetRow({ sheetRow: 2, orderNo: "#9309", paymentModeRaw: "Replacement", saleRaw: "", codRaw: "0", notesRaw: "Exchange #11126 old order #10004" })],
    );
    assert.equal(unclear[0]?.originalOrderNo, null);
    const deposit = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9301", paymentModeRaw: "Bank Deposit", saleRaw: "2200", codRaw: "0" }),
    ]);
    assert.equal(deposit[0]?.paymentMode, "bank_prepaid");
    assert.equal(deposit[0]?.outcome, "imported");
  });

  it("imports a blank sale amount with amount_unknown and stores 0.00", () => {
    const rows = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9302", saleRaw: "", paymentModeRaw: "Non-COD", codRaw: "" }),
    ]);
    assert.equal(rows[0]?.outcome, "imported_with_flag");
    assert.ok(rows[0]?.issueCodes.includes("amount_unknown"));
    assert.equal(rows[0]?.saleAmount, "0.00");
    assert.equal(rows[0]?.saleAmountUnknown, true);
    assert.ok(rows[0]?.detail?.includes("P&L"));
  });

  it("normalises Pakistani phone forms and keeps a foreign number as raw text", () => {
    assert.equal(normalizePkPhone("+9203094010011"), "03094010011");
    assert.equal(normalizePkPhone("00923094010012"), "03094010012");
    assert.equal(normalizePkPhone("+923001234567"), "03001234567");
    const local = plan([sheetRow({ sheetRow: 2, orderNo: "#9303", phoneRaw: "+9203094010011" })]);
    assert.equal(local[0]?.phoneNorm, "03094010011");
    assert.equal(local[0]?.outcome, "imported");
    const foreign = plan([sheetRow({ sheetRow: 2, orderNo: "#9304", phoneRaw: "+15550001111" })]);
    assert.equal(foreign[0]?.outcome, "imported_with_flag");
    assert.equal(foreign[0]?.phoneNorm, null);
    assert.equal(foreign[0]?.phoneRaw, "+15550001111");
    assert.ok(foreign[0]?.issueCodes.includes("phone_not_normalisable"));
  });

  it("imports cancelled and blank qty rows with a flag instead of rejecting them", () => {
    const cancelled = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9305", qtyRaw: "", statusRaw: "Cancelled", saleRaw: "1000", codRaw: "1000" }),
    ]);
    assert.equal(cancelled[0]?.status, "cancelled");
    assert.equal(cancelled[0]?.outcome, "imported_with_flag");
    assert.ok(cancelled[0]?.issueCodes.includes("qty_blank_or_zero"));
    assert.equal(cancelled[0]?.lines[0]?.qty, 0);
    const dispatched = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9306", qtyRaw: "0", statusRaw: "Dispatched" }),
    ]);
    assert.equal(dispatched[0]?.status, "dispatched");
    assert.equal(dispatched[0]?.lines[0]?.qty, 0);
    assert.ok(dispatched[0]?.issueCodes.includes("qty_blank_or_zero"));
  });

  it("maps Cancelled (Merged) to cancelled and keeps Cancel Pending open", () => {
    const merged = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9307", statusRaw: "Cancelled (Merged)" }),
    ]);
    assert.equal(merged[0]?.status, "cancelled");
    assert.equal(merged[0]?.mergedCancel, true);
    assert.ok(merged[0]?.issueCodes.includes("cancelled_merged"));
    const pending = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9308", statusRaw: "Cancel Pending", secondaryStatusRaw: "" }),
    ]);
    assert.equal(pending[0]?.status, "confirmed");
    assert.equal(pending[0]?.cancelPending, true);
    assert.ok(pending[0]?.issueCodes.includes("cancel_pending_kept_open"));
    assert.equal(pending[0]?.outcome, "imported_with_flag");
  });

  it("accepts a Product Cost written with a thousands comma", () => {
    const rows = plan([
      sheetRow({ sheetRow: 2, orderNo: "#9309", productCostRaw: "2,250", qtyRaw: "1", saleRaw: "4500", codRaw: "4500" }),
    ]);
    assert.equal(rows[0]?.outcome, "imported");
    assert.equal(rows[0]?.lines[0]?.unitCost, "2250.00");
    const split = plan([
      sheetRow({
        sheetRow: 2,
        orderNo: "#9310",
        skuRaw: "SEL-9001A, SEL-9001A",
        qtyRaw: "1, 1",
        productCostRaw: "1,750, 1,800",
        saleRaw: "6400",
      }),
    ]);
    assert.equal(split[0]?.lines[0]?.unitCost, "1750.00");
    assert.equal(split[0]?.lines[1]?.unitCost, "1800.00");
  });

  it("requires the order columns and defaults the CLI to dry run", () => {
    const headers = mapOrderHeaders(["Date", "Source", "Order #", "Phone", "SKU", "Qty", "Sale Amount", "Order Stage"]);
    assert.equal(headers.ok, true);
    assert.equal(mapOrderHeaders(["Date", "SKU"]).ok, false);
    const dry = parseSkuImportArgs(["--file", "examples/orders.example.csv"]);
    assert.equal(dry.ok && dry.args.mode, "dry_run");
    const apply = parseSkuImportArgs(["--file", "examples/manual-orders.example.csv", "--apply"]);
    assert.equal(apply.ok && apply.args.mode, "apply");
  });
});

describe("order import runs", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-orders-import-test" });
  let directory = "";

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "selection-orders-import-"));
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
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function counts(): Promise<{
    orders: number;
    lines: number;
    customers: number;
    history: number;
    skus: number;
    shipments: number;
    cn_review: number;
    movements: number;
    syncs: number;
    runs: number;
  }> {
    const result = await client.query<{
      orders: number;
      lines: number;
      customers: number;
      history: number;
      skus: number;
      shipments: number;
      cn_review: number;
      movements: number;
      syncs: number;
      runs: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM order_lines) AS lines,
        (SELECT count(*)::int FROM customers) AS customers,
        (SELECT count(*)::int FROM order_status_history) AS history,
        (SELECT count(*)::int FROM skus) AS skus,
        (SELECT count(*)::int FROM shipments) AS shipments,
        (SELECT count(*)::int FROM shipment_cn_review) AS cn_review,
        (SELECT count(*)::int FROM stock_movements) AS movements,
        (SELECT count(*)::int FROM shopify_inventory_sync) AS syncs,
        (SELECT count(*)::int FROM import_runs) AS runs
    `);
    const row = result.rows[0];
    if (!row) throw new Error("count query returned no row");
    return row;
  }

  it("agrees with the database status functions", async () => {
    const order = await client.query<{ raw: string; status: string | null }>(
      `SELECT raw, map_sheet_order_status(raw)::text AS status FROM unnest($1::text[]) AS raw`,
      [ORDER_STATUSES],
    );
    assert.deepEqual(
      order.rows.map((row) => [row.raw, row.status]),
      ORDER_STATUSES.map((raw) => [raw, mapSheetOrderStatus(raw)]),
    );
    const payment = await client.query<{ raw: string; status: string | null }>(
      `SELECT raw, map_sheet_payment_status(raw)::text AS status FROM unnest($1::text[]) AS raw`,
      [PAYMENT_STATUSES],
    );
    assert.deepEqual(
      payment.rows.map((row) => [row.raw, row.status]),
      PAYMENT_STATUSES.map((raw) => [raw, mapSheetPaymentStatus(raw)]),
    );
  });

  it("dry run writes the report and leaves orders, shipments, and stock unchanged", async () => {
    const before = await counts();
    const result = await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "dry_run", manageTransaction: false });
    const after = await counts();
    assert.equal(result.status, "finished");
    assert.equal(result.mode, "dry_run");
    assert.equal(result.rowsRead, 16);
    assert.equal(result.rowsImported, 11);
    assert.equal(result.rowsToReview, 9);
    assert.equal(result.rowsUnchanged, 0);
    assert.equal(result.rowsChanged, 0);
    assert.equal(result.report?.totals.sale_pkr_source, "38500.00");
    assert.equal(result.report?.totals.sale_pkr_would_import, "34500.00");
    assert.equal(result.report?.totals.cod_pkr_source, "29700.00");
    assert.equal(result.report?.totals.cod_pkr_would_import, "28700.00");
    assert.equal(result.report?.totals.pieces_source, 17);
    assert.equal(result.report?.totals.pieces_would_import, 12);
    assert.equal(result.report?.reviewRows.some((row) => row.issueCodes.includes("phone_not_normalisable") && row.detail), true);
    assert.equal(result.report?.checks.old_business, 1);
    assert.equal(result.report?.parcels.some((parcel) => parcel.cn === "EXCN9101"), true);
    assert.equal(after.orders, before.orders);
    assert.equal(after.lines, before.lines);
    assert.equal(after.customers, before.customers);
    assert.equal(after.history, before.history);
    assert.equal(after.skus, before.skus);
    assert.equal(after.shipments, before.shipments);
    assert.equal(after.cn_review, before.cn_review);
    assert.equal(after.movements, before.movements);
    assert.equal(after.syncs, before.syncs);
    assert.equal(after.runs, before.runs + 1);
  });

  it("applies orders through status history and does not create SKUs, shipments, or stock", async () => {
    const before = await counts();
    const result = await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    assert.equal(result.status, "finished");
    assert.equal(result.rowsImported, 11);
    const after = await counts();
    assert.equal(after.orders, before.orders + 11);
    assert.equal(after.lines, before.lines + 12);
    assert.equal(after.customers, before.customers + 10);
    assert.equal(after.history, before.history + 11);
    assert.equal(after.skus, before.skus);
    assert.equal(after.shipments, before.shipments);
    assert.equal(after.cn_review, before.cn_review);
    assert.equal(after.movements, before.movements);
    assert.equal(after.syncs, before.syncs);

    const created = await client.query<{ sku_code: string | null }>(
      "SELECT sku_code FROM skus WHERE sku_code = 'SEL-1001A-2'",
    );
    assert.equal(created.rowCount, 0);

    const delivered = await client.query<{
      status: string;
      phone_norm: string;
      sql_phone: string;
      is_old_business: boolean;
      cod_amount: string;
      from_status: string | null;
      to_status: string;
      change_source: string;
      history_rows: number;
    }>(`
      SELECT o.status::text AS status,
             c.phone_norm,
             normalize_pk_phone(o.ship_phone) AS sql_phone,
             o.is_old_business,
             o.cod_amount::text AS cod_amount,
             h.from_status::text AS from_status,
             h.to_status::text AS to_status,
             h.change_source,
             (SELECT count(*)::int FROM order_status_history AS hx WHERE hx.order_id = o.id) AS history_rows
      FROM orders AS o
      JOIN customers AS c ON c.id = o.customer_id
      JOIN order_status_history AS h ON h.order_id = o.id
      WHERE o.order_no = '#9101'
    `);
    assert.equal(delivered.rows[0]?.status, "delivered");
    assert.equal(delivered.rows[0]?.phone_norm, "03009101001");
    assert.equal(delivered.rows[0]?.phone_norm, delivered.rows[0]?.sql_phone);
    assert.equal(delivered.rows[0]?.is_old_business, false);
    assert.equal(Number(delivered.rows[0]?.cod_amount), 4500);
    assert.equal(delivered.rows[0]?.from_status, null);
    assert.equal(delivered.rows[0]?.to_status, "delivered");
    assert.equal(delivered.rows[0]?.change_source, "import");
    assert.equal(delivered.rows[0]?.history_rows, 1);

    const lines = await client.query<{ sku_code: string | null; unit_cost: string; unit_price: string }>(`
      SELECT s.sku_code, ol.unit_cost_snapshot::text AS unit_cost, ol.unit_price::text AS unit_price
      FROM order_lines AS ol
      LEFT JOIN skus AS s ON s.id = ol.sku_id
      JOIN orders AS o ON o.id = ol.order_id
      WHERE o.order_no = '#9102'
      ORDER BY ol.line_no
    `);
    assert.deepEqual(
      lines.rows.map((row) => row.sku_code),
      ["SEL-9002B-1", "SEL-9002B-2"],
    );
    assert.equal(Number(lines.rows[0]?.unit_cost), 1750);
    assert.equal(Number(lines.rows[1]?.unit_cost), 1800);
    assert.equal(Number(lines.rows[0]?.unit_price), 3200);

    const alias = await client.query<{ sku_code: string; sku_text_raw: string }>(`
      SELECT s.sku_code, ol.sku_text_raw
      FROM order_lines AS ol
      JOIN skus AS s ON s.id = ol.sku_id
      JOIN orders AS o ON o.id = ol.order_id
      WHERE o.order_no = '#9103'
    `);
    assert.equal(alias.rows[0]?.sku_code, "SEL-9001A");
    assert.equal(alias.rows[0]?.sku_text_raw, "sel 9001 a");

    const unmatched = await client.query<{ sku_id: string | null; sku_text_raw: string; reason: string }>(`
      SELECT ol.sku_id::text AS sku_id, ol.sku_text_raw, q.reason::text AS reason
      FROM order_lines AS ol
      JOIN orders AS o ON o.id = ol.order_id
      JOIN sku_review_order_lines AS v ON v.order_line_id = ol.id
      JOIN sku_review_queue AS q ON q.id = v.review_id
      WHERE o.order_no = '#9104'
    `);
    assert.equal(unmatched.rows[0]?.sku_id, null);
    assert.equal(unmatched.rows[0]?.sku_text_raw, "EXAMPLE: SEL-1001A-2");
    assert.equal(unmatched.rows[0]?.reason, "not_in_sku_master");

    const oldBusiness = await client.query<{ order_no: string; is_old_business: boolean; order_date: string }>(`
      SELECT order_no, is_old_business, order_date::text AS order_date
      FROM orders
      WHERE order_no IN ('#9107', '#9108')
      ORDER BY order_no
    `);
    assert.deepEqual(oldBusiness.rows, [
      { order_no: "#9107", is_old_business: true, order_date: "2026-11-01" },
      { order_no: "#9108", is_old_business: false, order_date: "2026-08-01" },
    ]);
    const remitted = await client.query<{ status: string; payment_status: string; cod_amount: string }>(`
      SELECT status::text AS status, payment_status::text AS payment_status, cod_amount::text AS cod_amount
      FROM orders WHERE order_no = '#9108'
    `);
    assert.equal(remitted.rows[0]?.status, "delivered");
    assert.equal(remitted.rows[0]?.payment_status, "remitted");
    assert.equal(Number(remitted.rows[0]?.cod_amount), 0);

    const cancel = await client.query<{ status: string; cancel_pending: boolean }>(
      "SELECT status::text AS status, cancel_pending FROM orders WHERE order_no = '#9109'",
    );
    assert.equal(cancel.rows[0]?.status, "dispatched");
    assert.equal(cancel.rows[0]?.cancel_pending, true);

    const courier = await client.query<{ status: string; flagged: boolean }>(`
      SELECT status::text AS status, courier_returned_at IS NOT NULL AS flagged
      FROM orders WHERE order_no = '#9112'
    `);
    assert.equal(courier.rows[0]?.status, "dispatched");
    assert.equal(courier.rows[0]?.flagged, true);

    const cod = await client.query<{ cod_amount: string }>(
      "SELECT cod_amount::text AS cod_amount FROM orders WHERE order_no = '#9114'",
    );
    assert.equal(Number(cod.rows[0]?.cod_amount), 4000);

    const shopify = await client.query<{ shopify_order_id: string }>(
      "SELECT shopify_order_id::text AS shopify_order_id FROM orders WHERE order_no = '#9101'",
    );
    assert.equal(shopify.rows[0]?.shopify_order_id, "9101001");

    await client.query("SAVEPOINT direct_status");
    await assert.rejects(
      client.query("UPDATE orders SET status = 'cancelled' WHERE order_no = '#9101'"),
      /order_status_history/,
    );
    await client.query("ROLLBACK TO SAVEPOINT direct_status");

    const again = await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const afterAgain = await counts();
    assert.equal(again.rowsUnchanged, 16);
    assert.equal(again.rowsImported, 0);
    assert.equal(again.rowsChanged, 0);
    assert.equal(afterAgain.orders, after.orders);
    assert.equal(afterAgain.lines, after.lines);
    assert.equal(afterAgain.movements, before.movements);
    assert.equal(afterAgain.shipments, before.shipments);
  });

  it("lists a changed order for review and leaves the stored sale as it was", async () => {
    const filePath = path.join(directory, "changed.example.csv");
    const header = "Date,Source,Order #,Phone,SKU,Qty,Sale Amount,Order Stage,Courier,CN/Tracking #\n";
    await writeFile(filePath, `${header}2026-11-02,Shopify,#9191,03009101991,SEL-9001A,1,1500,Delivered,M&P,EXCN9191\n`);
    const sourceName = "EXAMPLE: changed order";
    const first = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(first.rowsImported, 1);
    await writeFile(filePath, `${header}2026-11-02,Shopify,#9191,03009101991,SEL-9001A,1,1800,Delivered,M&P,EXCN9191\n`);
    const second = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(second.rowsChanged, 1);
    assert.equal(second.rowsImported, 0);
    assert.equal(second.report?.reviewRows[0]?.issueCodes[0], "changed_since_last_import");
    const sale = await client.query<{ sale_amount: string; n: number }>(
      "SELECT sale_amount::text AS sale_amount, count(*)::int AS n FROM orders WHERE order_no = '#9191' GROUP BY sale_amount",
    );
    assert.equal(sale.rows.length, 1);
    assert.equal(Number(sale.rows[0]?.sale_amount), 1500);
    const review = await client.query<{ issue_code: string; status: string }>(
      `SELECT issue_code, status::text AS status
       FROM import_review_items
       WHERE source_name = $1 AND issue_code = 'changed_since_last_import'`,
      [sourceName],
    );
    assert.deepEqual(review.rows, [{ issue_code: "changed_since_last_import", status: "open" }]);
    const raw = await client.query<{ cn: string }>(
      `SELECT raw_values->>'cn' AS cn
       FROM import_review_items
       WHERE source_name = $1 AND issue_code = 'changed_since_last_import'`,
      [sourceName],
    );
    assert.equal(raw.rows[0]?.cn, "EXCN9191");
  });

  it("does not import a second Shopify order with the same shopify order id", async () => {
    await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const filePath = path.join(directory, "same-shopify.example.csv");
    await writeFile(
      filePath,
      "Date,Source,Order #,Phone,SKU,Qty,Sale Amount,Order Stage,Shopify Order Id\n2026-11-02,Shopify,#9192,03009101992,SEL-9001A,1,1000,Placed,9101001\n",
    );
    const result = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName: "EXAMPLE: same shopify id",
      example: true,
      manageTransaction: false,
    });
    assert.equal(result.rowsImported, 0);
    assert.equal(result.rowsToReview, 1);
    assert.equal(result.report?.reviewRows[0]?.issueCodes[0], "order_already_exists");
    const orders = await client.query("SELECT 1 FROM orders WHERE order_no = '#9192'");
    assert.equal(orders.rowCount, 0);
  });

  it("imports manual orders by sheet row and skips a CN already accepted from Orders", async () => {
    await runOrderImport(client, { filePath: ORDERS_CSV, kind: "orders", mode: "apply", manageTransaction: false });
    const before = await counts();
    const result = await runOrderImport(client, {
      filePath: MANUAL_CSV,
      kind: "manual",
      mode: "apply",
      manageTransaction: false,
    });
    assert.equal(result.status, "finished");
    assert.equal(result.rowsRead, 7);
    assert.equal(result.rowsImported, 5);
    assert.equal(result.report?.reviewRows.some((row) => row.issueCodes.includes("duplicate_order_row")), true);
    const after = await counts();
    assert.equal(after.orders, before.orders + 5);
    assert.equal(after.shipments, before.shipments);
    assert.equal(after.movements, before.movements);
    assert.equal(after.skus, before.skus);

    const linked = await client.query<{ source_key: string; order_no: string; external_ref: string | null; ship_address: string | null; status: string }>(`
      SELECT l.source_key, o.order_no, o.external_ref, o.ship_address, o.status::text AS status
      FROM import_row_links AS l
      JOIN orders AS o ON o.id = l.target_id
      WHERE l.target_table = 'orders' AND l.source_key = 'sheet_manual:r2'
    `);
    assert.equal(linked.rows[0]?.order_no, "M-009005");
    assert.equal(linked.rows[0]?.external_ref, "EXAMPLEMSG9201");
    assert.equal(linked.rows[0]?.ship_address, "EXAMPLE: House 9");
    assert.equal(linked.rows[0]?.status, "confirmed");

    const explicit = await client.query<{ status: string }>(
      "SELECT status::text AS status FROM orders WHERE order_no = 'M-9101'",
    );
    assert.equal(explicit.rows[0]?.status, "confirmed");
    const duplicateParcel = await client.query(
      "SELECT 1 FROM orders WHERE ship_phone = '03009102005'",
    );
    assert.equal(duplicateParcel.rowCount, 0);

    const queue = await client.query<{ raw_text: string; reason: string }>(`
      SELECT raw_text, reason::text AS reason
      FROM sku_review_queue
      WHERE source = 'manual_orders_sheet' AND raw_text = 'EXAMPLE: not-a-code'
    `);
    assert.deepEqual(queue.rows, [{ raw_text: "EXAMPLE: not-a-code", reason: "bad_format" }]);

    const notes = await client.query<{ notes: string }>(
      "SELECT notes FROM orders WHERE order_no LIKE 'M-009%' OR order_no = 'M-9101' ORDER BY order_no",
    );
    assert.ok(notes.rows.every((row) => row.notes.startsWith("EXAMPLE:")));

    const again = await runOrderImport(client, {
      filePath: MANUAL_CSV,
      kind: "manual",
      mode: "apply",
      manageTransaction: false,
    });
    const afterAgain = await counts();
    assert.equal(again.rowsUnchanged, 7);
    assert.equal(again.rowsImported, 0);
    assert.equal(afterAgain.orders, after.orders);

    const badPhone = await client.query<{ customer_id: string | null; ship_phone: string }>(
      "SELECT customer_id::text AS customer_id, ship_phone FROM orders WHERE ship_phone = '999'",
    );
    assert.equal(badPhone.rows[0]?.customer_id, null);
    assert.equal(badPhone.rows[0]?.ship_phone, "999");
  });

  it("applies the chunk-1 sheet cases, keeps dry run off business tables, and does not duplicate on re-run", async () => {
    const filePath = path.join(directory, "chunk1.example.csv");
    const header =
      "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Order Stage,Product Cost,Notes\n";
    const body = [
      '2026-11-20,WhatsApp Retail,#9401,EXAMPLE Retail,03009401001,SEL-9001A,1,1500,0,0,Non-COD,Paid,Delivered,"2,250",EXAMPLE: retail non-cod',
      "2026-11-20,WhatsApp Reseller,#9402,EXAMPLE Reseller,03009401002,SEL-9001A,1,,0,0,Replacement,Paid,Delivered,,EXAMPLE: replacement",
      "2026-11-20,Shopify,#9403,EXAMPLE Deposit,03009401003,SEL-9001A,1,2200,0,0,Bank Deposit,Paid,Delivered,,EXAMPLE: bank deposit",
      "2026-11-20,Shopify,#9404,EXAMPLE Blank Sale,03009401004,SEL-9001A,1,,0,0,Non-COD,Pending,Delivered,,EXAMPLE: blank sale",
      "2026-11-20,Shopify,#9405,EXAMPLE Pk Phone,+9203094010015,SEL-9001A,1,1000,0,1000,COD,Pending,Placed,,EXAMPLE: pk phone",
      "2026-11-20,Shopify,#9406,EXAMPLE Intl,00923094010016,SEL-9001A,1,1000,0,1000,COD,Pending,Placed,,EXAMPLE: 0092 phone",
      "2026-11-20,Shopify,#9407,EXAMPLE Plus, +923001112223,SEL-9001A,1,1000,0,1000,COD,Pending,Placed,,EXAMPLE: plus 92",
      "2026-11-20,Shopify,#9408,EXAMPLE Foreign,+15550001111,SEL-9001A,1,1000,0,1000,COD,Pending,Placed,,EXAMPLE: foreign phone",
      "2026-11-20,Shopify,#9409,EXAMPLE Cancelled,03009401009,SEL-9001A,,1000,0,1000,COD,Pending,Cancelled,,EXAMPLE: cancelled blank qty",
      "2026-11-20,Shopify,#9410,EXAMPLE Merged,03009401010,SEL-9001A,1,1000,0,1000,COD,Pending,Cancelled (Merged),,EXAMPLE: merged",
      "2026-11-20,Shopify,#9411,EXAMPLE Pending,03009401011,SEL-9001A,1,1000,0,1000,COD,Pending,Cancel Pending,,EXAMPLE: cancel pending",
    ].join("\n");
    await writeFile(filePath, `${header}${body}\n`);
    const sourceName = "EXAMPLE: chunk 1 blockers";
    const before = await counts();
    const dry = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "dry_run",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    const afterDry = await counts();
    assert.equal(dry.status, "finished");
    assert.equal(dry.rowsRead, 11);
    assert.equal(dry.rowsImported, 11);
    assert.equal(afterDry.orders, before.orders);
    assert.equal(afterDry.customers, before.customers);
    assert.equal(afterDry.lines, before.lines);
    assert.ok(dry.report?.reviewRows.every((row) => row.detail));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("amount_unknown")));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("replacement_parcel")));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("phone_not_normalisable")));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("qty_blank_or_zero")));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("cancelled_merged")));
    assert.ok(dry.report?.reviewRows.some((row) => row.issueCodes.includes("cancel_pending_kept_open")));

    const applied = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(applied.rowsImported, 11);
    const stored = await client.query<{
      order_no: string;
      channel: string;
      payment_mode: string;
      sale_amount: string;
      sale_amount_unknown: boolean;
      exchange_reason: string | null;
      status: string;
      cancel_pending: boolean;
      customer_id: string | null;
      ship_phone: string;
      notes: string;
      qty: number;
      unit_cost: string | null;
      phone_norm: string | null;
    }>(`
      SELECT o.order_no, o.channel::text AS channel, o.payment_mode::text AS payment_mode,
             o.sale_amount::text AS sale_amount, o.sale_amount_unknown, o.exchange_reason::text AS exchange_reason, o.status::text AS status,
             o.cancel_pending, o.customer_id::text AS customer_id, o.ship_phone, o.notes,
             ol.qty, ol.unit_cost_snapshot::text AS unit_cost, c.phone_norm
      FROM orders AS o
      JOIN order_lines AS ol ON ol.order_id = o.id
      LEFT JOIN customers AS c ON c.id = o.customer_id
      WHERE o.order_no BETWEEN '#9401' AND '#9411'
      ORDER BY o.order_no
    `);
    const byNo = new Map(stored.rows.map((row) => [row.order_no, row]));
    assert.equal(byNo.get("#9401")?.channel, "whatsapp");
    assert.equal(byNo.get("#9401")?.payment_mode, "bank_prepaid");
    assert.equal(Number(byNo.get("#9401")?.unit_cost), 2250);
    assert.equal(byNo.get("#9402")?.channel, "reseller");
    assert.equal(Number(byNo.get("#9402")?.sale_amount), 0);
    assert.equal(byNo.get("#9402")?.sale_amount_unknown, false);
    assert.equal(byNo.get("#9402")?.exchange_reason, "unknown");
    assert.match(byNo.get("#9402")?.notes ?? "", /Replacement parcel/);
    assert.equal(byNo.get("#9403")?.payment_mode, "bank_prepaid");
    assert.equal(byNo.get("#9404")?.sale_amount_unknown, true);
    assert.equal(Number(byNo.get("#9404")?.sale_amount), 0);
    assert.equal(byNo.get("#9405")?.phone_norm, "03094010015");
    assert.equal(byNo.get("#9406")?.phone_norm, "03094010016");
    assert.equal(byNo.get("#9407")?.phone_norm, "03001112223");
    assert.equal(byNo.get("#9408")?.customer_id, null);
    assert.equal(byNo.get("#9408")?.ship_phone, "+15550001111");
    assert.equal(byNo.get("#9409")?.status, "cancelled");
    assert.equal(byNo.get("#9409")?.qty, 0);
    assert.equal(byNo.get("#9410")?.status, "cancelled");
    assert.match(byNo.get("#9410")?.notes ?? "", /Cancelled \(Merged\)/);
    assert.equal(byNo.get("#9411")?.status, "confirmed");
    assert.equal(byNo.get("#9411")?.cancel_pending, true);

    const gap = await client.query<{ kind: string; label: string }>(`
      SELECT kind, label FROM pnl_data_gaps
      WHERE kind = 'sale_amount_unknown' AND label LIKE '#9404%'
    `);
    assert.equal(gap.rowCount, 1);
    const sales = await client.query<{ sale_amount: string }>(`
      SELECT sale_amount::text AS sale_amount
      FROM pnl_order_events
      WHERE order_no = '#9404' AND to_status = 'delivered' AND sale_amount_unknown
    `);
    assert.equal(sales.rowCount, 1);

    const again = await runOrderImport(client, {
      filePath,
      kind: "orders",
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    const afterAgain = await counts();
    assert.equal(again.rowsUnchanged, 11);
    assert.equal(again.rowsImported, 0);
    assert.equal(afterAgain.orders, before.orders + 11);
  });
});
