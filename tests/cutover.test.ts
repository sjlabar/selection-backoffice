import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  buildCutoverReconcile,
  formatReconcileNumber,
  parseViewerRole,
  readCutover,
  reconcileToCsv,
  roleMayViewCutover,
} from "../src/lib/cutover";
import {
  ORDER_STATUS_KEYS,
  emptyOrderStatusCounts,
  type OpeningSourceSummary,
  type OrderSourceSummary,
  type OrderStatusKey,
  type ReturnSourceSummary,
  type ShipmentSourceSummary,
} from "../src/lib/import-report";
import { runOrderImport } from "../src/lib/import-orders";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

function statusGaps(): Record<OrderStatusKey, string[]> {
  return {
    placed: [],
    confirmed: [],
    dispatched: [],
    delivered: [],
    returned: [],
    cancelled: [],
    unmapped: [],
  };
}

function orderSummary(patch: Partial<OrderSourceSummary> = {}): OrderSourceSummary {
  return {
    rows_read: 0,
    orders_by_status: emptyOrderStatusCounts(),
    expected_by_status: emptyOrderStatusCounts(),
    gap_keys_by_status: statusGaps(),
    sale_pkr: "0.00",
    expected_sale_pkr: "0.00",
    cod_pkr: "0.00",
    expected_cod_pkr: "0.00",
    sale_gap: [],
    cod_gap: [],
    ...patch,
  };
}

function queues(patch: Partial<{
  openingReviewOpen: number;
  skuReviewOpen: number;
  cnReview: number;
  notFoundOpen: number;
  importReviewOpen: number;
  adjustmentsPending: number;
  shopifySyncEnabled: boolean;
}> = {}) {
  return {
    openingReviewOpen: 0,
    skuReviewOpen: 0,
    cnReview: 0,
    notFoundOpen: 0,
    importReviewOpen: 0,
    adjustmentsPending: 0,
    shopifySyncEnabled: false,
    unmatchedSettlements: 0,
    ...patch,
  };
}

function software() {
  return {
    ordersByStatus: {} as Record<string, number>,
    salePaisa: 0,
    codPaisa: 0,
    shipmentsByCourier: {} as Record<string, number>,
    scans: 0,
    receipts: 0,
    notFound: 0,
    stock: [] as { skuCode: string; location: string; qty: number }[],
    settlements: {} as Record<string, { statements: number; lines: number; netPaisa: number; codPaisa: number }>,
  };
}

function reviews() {
  return {
    imports: [] as {
      id: string;
      runId: string | null;
      area: string;
      issueCode: string;
      sourceKey: string;
      status: string;
    }[],
    sku: [] as { id: string; rawText: string; reason: string; status: string; sourceKey: string | null }[],
    cn: [] as { id: string; orderRef: string | null; reason: string; courier: string | null }[],
    opening: [] as {
      id: string;
      skuText: string;
      sourceKey: string;
      issue: string;
      status: string;
      location: string | null;
    }[],
  };
}

const ALL_SLOTS = ["orders", "manual", "shipments", "shipments_manual", "returns", "opening_stock", "courier_payments"] as const;

function reconcile(input: {
  orders?: { runId: string; dryRun: boolean; summary: OrderSourceSummary }[];
  shipments?: { runId: string; dryRun: boolean; summary: ShipmentSourceSummary }[];
  returns?: { runId: string; dryRun: boolean; summary: ReturnSourceSummary } | null;
  opening?: { runId: string; dryRun: boolean; summary: OpeningSourceSummary } | null;
  filled?: (typeof ALL_SLOTS)[number][];
  live?: ReturnType<typeof software>;
  reviewRows?: ReturnType<typeof reviews>;
  queue?: ReturnType<typeof queues>;
}) {
  return buildCutoverReconcile({
    bundle: {
      orders: input.orders ?? [],
      shipments: input.shipments ?? [],
      returns: input.returns ?? null,
      opening: input.opening ?? null,
      payments: null,
      filled: new Set(input.filled ?? ALL_SLOTS),
      runs: [],
      example: false,
    },
    software: input.live ?? software(),
    reviews: input.reviewRows ?? reviews(),
    queues: input.queue ?? queues(),
  });
}

function line(result: ReturnType<typeof reconcile>, id: string) {
  const found = result.lines.find((item) => item.id === id);
  assert.ok(found, id);
  return found;
}

describe("cutover reconcile", () => {
  it("accepts a role code and rejects anything else", () => {
    assert.equal(parseViewerRole("manager"), "manager");
    assert.equal(parseViewerRole(" order_team "), "order_team");
    assert.equal(parseViewerRole(""), null);
    assert.equal(parseViewerRole("Owner"), null);
    assert.equal(parseViewerRole("manager;drop"), null);
  });

  it("does not highlight a status gap that a review row covers", () => {
    const counts = emptyOrderStatusCounts();
    counts.placed = 5;
    const expected = emptyOrderStatusCounts();
    expected.placed = 4;
    const gaps = statusGaps();
    gaps.placed = ["sheet_orders:#1"];
    const reviewRows = reviews();
    reviewRows.imports.push({
      id: "9",
      runId: "3",
      area: "orders",
      issueCode: "phone_not_normalisable",
      sourceKey: "sheet_orders:#1",
      status: "open",
    });
    const result = reconcile({
      filled: ["orders"],
      orders: [{ runId: "3", dryRun: false, summary: orderSummary({ orders_by_status: counts, expected_by_status: expected, gap_keys_by_status: gaps }) }],
      live: { ...software(), ordersByStatus: { placed: 4 } },
      reviewRows,
    });
    const placed = line(result, "orders:status:placed");
    assert.equal(placed.difference, 1);
    assert.equal(placed.unexplained, false);
    assert.equal(placed.reviews[0]?.href, "/import/3#reviews");
    assert.equal(result.unexplainedCount, 0);
  });

  it("highlights a status gap with no review row", () => {
    const counts = emptyOrderStatusCounts();
    counts.placed = 5;
    const expected = emptyOrderStatusCounts();
    expected.placed = 4;
    const gaps = statusGaps();
    gaps.placed = ["sheet_orders:#1"];
    const result = reconcile({
      filled: ["orders"],
      orders: [{ runId: "3", dryRun: false, summary: orderSummary({ orders_by_status: counts, expected_by_status: expected, gap_keys_by_status: gaps }) }],
      live: { ...software(), ordersByStatus: { placed: 4 } },
    });
    assert.equal(line(result, "orders:status:placed").unexplained, true);
  });

  it("does not treat returns that the returns import marked as an unexplained status gap", () => {
    const counts = emptyOrderStatusCounts();
    counts.dispatched = 3;
    const expected = emptyOrderStatusCounts();
    expected.dispatched = 3;
    const result = reconcile({
      filled: ["orders", "returns"],
      orders: [{ runId: "3", dryRun: false, summary: orderSummary({ orders_by_status: counts, expected_by_status: expected }) }],
      returns: {
        runId: "5",
        dryRun: false,
        summary: {
          rows_read: 2,
          scans: 2,
          expected_scans: 2,
          receipts: 2,
          expected_receipts: 2,
          not_found: 0,
          expected_not_found: 0,
          orders_marked_returned: 2,
          scan_gap_keys: [],
          receipt_gap_keys: [],
          not_found_gap_keys: [],
        },
      },
      live: { ...software(), ordersByStatus: { dispatched: 1, returned: 2 } },
    });
    const dispatched = line(result, "orders:status:dispatched");
    const returned = line(result, "orders:status:returned");
    assert.equal(dispatched.difference, 2);
    assert.equal(dispatched.unexplained, false);
    assert.match(dispatched.note ?? "", /returns import/);
    assert.equal(returned.difference, -2);
    assert.equal(returned.unexplained, false);
  });

  it("highlights live rows the import did not write, even when a review exists", () => {
    const counts = emptyOrderStatusCounts();
    counts.placed = 5;
    const expected = emptyOrderStatusCounts();
    expected.placed = 4;
    const gaps = statusGaps();
    gaps.placed = ["sheet_orders:#1"];
    const reviewRows = reviews();
    reviewRows.imports.push({
      id: "9",
      runId: "3",
      area: "orders",
      issueCode: "phone_not_normalisable",
      sourceKey: "sheet_orders:#1",
      status: "open",
    });
    const result = reconcile({
      filled: ["orders"],
      orders: [{ runId: "3", dryRun: false, summary: orderSummary({ orders_by_status: counts, expected_by_status: expected, gap_keys_by_status: gaps }) }],
      live: { ...software(), ordersByStatus: { placed: 6 } },
      reviewRows,
    });
    const placed = line(result, "orders:status:placed");
    assert.equal(placed.difference, -1);
    assert.equal(placed.unexplained, true);
    assert.equal(placed.reviews.length, 1);
  });

  it("treats a sheet COD difference as explained when the review row exists and the software matches", () => {
    const reviewRows = reviews();
    reviewRows.imports.push({
      id: "4",
      runId: "3",
      area: "orders",
      issueCode: "cod_sheet_differs",
      sourceKey: "sheet_orders:#9114",
      status: "open",
    });
    const result = reconcile({
      filled: ["orders"],
      orders: [
        {
          runId: "3",
          dryRun: false,
          summary: orderSummary({
            cod_pkr: "10.00",
            expected_cod_pkr: "40.00",
            cod_gap: [{ source_key: "sheet_orders:#9114", amount_pkr: "-30.00" }],
          }),
        },
      ],
      live: { ...software(), codPaisa: 4000 },
      reviewRows,
    });
    const cod = line(result, "orders:cod");
    assert.equal(cod.difference, -3000);
    assert.equal(cod.unexplained, false);
    assert.equal(formatReconcileNumber("money", cod.difference), "-30.00");
  });

  it("explains a shipment that was not imported by the CN review list", () => {
    const summary: ShipmentSourceSummary = {
      rows_read: 2,
      by_courier: [
        {
          courier: "M&P",
          count: 2,
          expected: 1,
          gap_keys: [{ source_key: "sheet_orders:#9111", order_no: "#9111" }],
        },
      ],
    };
    const reviewRows = reviews();
    reviewRows.cn.push({ id: "7", orderRef: "#9111", reason: "duplicate_cn", courier: "M&P" });
    const result = reconcile({
      filled: ["shipments"],
      shipments: [{ runId: "8", dryRun: false, summary }],
      live: { ...software(), shipmentsByCourier: { "M&P": 1 } },
      reviewRows,
    });
    const row = line(result, "shipments:courier:M&P");
    assert.equal(row.difference, 1);
    assert.equal(row.unexplained, false);
    assert.equal(row.reviews[0]?.queue, "shipment_cn_review");
  });

  it("compares return scans, receipts, and not-found counts", () => {
    const summary: ReturnSourceSummary = {
      rows_read: 4,
      scans: 4,
      expected_scans: 4,
      receipts: 2,
      expected_receipts: 2,
      not_found: 1,
      expected_not_found: 1,
      orders_marked_returned: 0,
      scan_gap_keys: [],
      receipt_gap_keys: [],
      not_found_gap_keys: [],
    };
    const matched = reconcile({
      filled: ["returns"],
      returns: { runId: "5", dryRun: false, summary },
      live: { ...software(), scans: 4, receipts: 2, notFound: 1 },
    });
    assert.equal(line(matched, "returns:scans").unexplained, false);
    assert.equal(line(matched, "returns:not-found").unexplained, false);
    const extra = reconcile({
      filled: ["returns"],
      returns: { runId: "5", dryRun: false, summary },
      live: { ...software(), scans: 5, receipts: 2, notFound: 2 },
    });
    assert.equal(line(extra, "returns:scans").unexplained, true);
    assert.equal(line(extra, "returns:not-found").unexplained, true);
  });

  it("compares each counted SKU with on hand and keeps a review row from blocking", () => {
    const summary: OpeningSourceSummary = {
      rows_read: 2,
      lines: [
        {
          sku: "SEL-9001A",
          sku_code: "SEL-9001A",
          location: "WH",
          quantity: 4,
          disposition: "opening",
          source_key: "count:1",
          issue_codes: [],
        },
        {
          sku: "EXAMPLE: SEL-1032B",
          sku_code: null,
          location: "WH",
          quantity: null,
          disposition: "review",
          source_key: "count:bad",
          issue_codes: ["negative_qty"],
        },
      ],
    };
    const reviewRows = reviews();
    reviewRows.opening.push({
      id: "2",
      skuText: "EXAMPLE: SEL-1032B",
      sourceKey: "count:bad",
      issue: "negative_qty",
      status: "open",
      location: "WH",
    });
    const result = reconcile({
      filled: ["opening_stock"],
      opening: { runId: "6", dryRun: false, summary },
      live: { ...software(), stock: [{ skuCode: "SEL-9001A", location: "WH", qty: 4 }] },
      reviewRows,
    });
    assert.equal(line(result, "stock:count:1").unexplained, false);
    assert.equal(line(result, "stock:count:bad").unexplained, false);
    assert.equal(line(result, "stock:count:bad").reviews[0]?.queue, "stock_opening_review");
  });

  it("highlights on-hand stock the count did not include, and a count that does not match", () => {
    const summary: OpeningSourceSummary = {
      rows_read: 1,
      lines: [
        {
          sku: "SEL-9001A",
          sku_code: "SEL-9001A",
          location: "WH",
          quantity: 4,
          disposition: "opening",
          source_key: "count:1",
          issue_codes: [],
        },
      ],
    };
    const result = reconcile({
      filled: ["opening_stock"],
      opening: { runId: "6", dryRun: false, summary },
      live: {
        ...software(),
        stock: [
          { skuCode: "SEL-9001A", location: "WH", qty: 1 },
          { skuCode: "SEL-9002B-1", location: "WH", qty: 3 },
        ],
      },
    });
    assert.equal(line(result, "stock:count:1").unexplained, true);
    const extra = result.lines.find((item) => item.label === "Stock · SEL-9002B-1 · WH");
    assert.equal(extra?.unexplained, true);
    assert.match(extra?.note ?? "", /not on the physical count/);
  });

  it("blocks on open opening-stock review and unexplained lines, and leaves other queues open", () => {
    const counts = emptyOrderStatusCounts();
    counts.confirmed = 1;
    const result = reconcile({
      filled: ["orders"],
      orders: [{ runId: "3", dryRun: false, summary: orderSummary({ orders_by_status: counts, expected_by_status: counts }) }],
      live: { ...software(), ordersByStatus: { confirmed: 2 } },
      queue: queues({ openingReviewOpen: 2, skuReviewOpen: 4, adjustmentsPending: 1 }),
    });
    const blocking = result.blocking.filter((item) => item.count > 0).map((item) => item.id);
    assert.ok(blocking.includes("opening-review"));
    assert.ok(blocking.includes("unexplained"));
    assert.ok(blocking.includes("missing:manual"));
    assert.equal(result.openQueues.find((item) => item.id === "sku-review")?.count, 4);
    assert.equal(result.blocking.some((item) => item.id === "sku-review"), false);
    const csv = reconcileToCsv(result);
    assert.match(csv, /^area,line,source,software,difference,unexplained,reviews/);
    assert.match(csv, /yes/);
  });

  it("does not compare an area that has no finished import", () => {
    const result = reconcile({ filled: [], queue: queues() });
    assert.equal(result.lines.length, 0);
    assert.equal(result.blocking.filter((item) => item.id.startsWith("missing:")).length, 7);
  });
});

describe("cutover reconcile database", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-cutover-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  it("lets the manager and the owner view, and no other placeholder role", async () => {
    assert.equal(await roleMayViewCutover(client, "owner"), true);
    assert.equal(await roleMayViewCutover(client, "manager"), true);
    assert.equal(await roleMayViewCutover(client, "accountant"), false);
    assert.equal(await roleMayViewCutover(client, "warehouse"), false);
    assert.equal(await roleMayViewCutover(client, "order_team"), false);
  });

  it("records order source totals and the reconcile reads them", async () => {
    const result = await runOrderImport(client, {
      filePath: path.join(process.cwd(), "examples", "orders.example.csv"),
      kind: "orders",
      mode: "dry_run",
      manageTransaction: false,
    });
    const summary = result.report?.source_summary;
    assert.ok(summary);
    const counted = ORDER_STATUS_KEYS.reduce((total, key) => total + summary.orders_by_status[key], 0);
    assert.equal(counted, result.rowsRead);
    assert.equal(summary.sale_pkr, result.report?.totals.sale_pkr_source);
    assert.equal(summary.cod_pkr, result.report?.totals.cod_pkr_source);
    for (const key of ORDER_STATUS_KEYS) {
      assert.equal(
        summary.gap_keys_by_status[key].length,
        summary.orders_by_status[key] - summary.expected_by_status[key],
      );
    }
    assert.equal(sumPaisa(summary.sale_gap.map((gap) => gap.amount_pkr)), toPaisa(summary.sale_pkr) - toPaisa(summary.expected_sale_pkr));
    assert.equal(sumPaisa(summary.cod_gap.map((gap) => gap.amount_pkr)), toPaisa(summary.cod_pkr) - toPaisa(summary.expected_cod_pkr));

    const reconcileResult = await readCutover(client);
    const run = reconcileResult.runs.find((item) => item.id === result.runId);
    assert.ok(run);
    assert.equal(run.slot, "orders");
    assert.equal(run.mode, "dry_run");
    const sale = reconcileResult.lines.find((item) => item.id === "orders:sale");
    assert.equal(sale?.source, toPaisa("38500.00"));
    assert.equal(reconcileResult.example, true);
  });
});

function toPaisa(amount: string): number {
  const negative = amount.startsWith("-");
  const [whole, frac = ""] = amount.replace("-", "").split(".");
  const paisa = Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
  return negative ? -paisa : paisa;
}

function sumPaisa(amounts: string[]): number {
  return amounts.reduce((total, amount) => total + toPaisa(amount), 0);
}
