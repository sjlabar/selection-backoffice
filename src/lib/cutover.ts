import { issueLabel } from "@/lib/import-format";
import {
  ORDER_STATUS_KEYS,
  emptyOrderStatusCounts,
  isOpeningStockReport,
  isOrderImportReport,
  isReturnImportReport,
  isSettlementImportReport,
  isShipmentImportReport,
  type OpeningSourceSummary,
  type OrderSourceSummary,
  type OrderStatusCounts,
  type OrderStatusKey,
  type ReturnSourceSummary,
  type SettlementSourceSummary,
  type ShipmentSourceSummary,
} from "@/lib/import-report";
import type { SqlClient } from "@/lib/import-run";

export const CUTOVER_PERMISSION = "view_cutover";

const STATUS_LABEL: Record<OrderStatusKey, string> = {
  placed: "Placed",
  confirmed: "Confirmed",
  dispatched: "Dispatched",
  delivered: "Delivered",
  returned: "Returned",
  cancelled: "Cancelled",
  unmapped: "Status not mapped",
};

const SLOTS = [
  { id: "orders", label: "Orders" },
  { id: "manual", label: "Manual orders" },
  { id: "shipments", label: "Shipments from Orders" },
  { id: "shipments_manual", label: "Shipments from Manual orders" },
  { id: "returns", label: "Returns scans" },
  { id: "opening_stock", label: "Opening stock" },
  { id: "courier_payments", label: "Courier payments" },
] as const;

type SlotId = (typeof SLOTS)[number]["id"];

export type ReviewLink = {
  queue: string;
  id: string;
  href: string;
  label: string;
};

export type ReconcileLine = {
  id: string;
  area: string;
  label: string;
  unit: "count" | "money";
  source: number | null;
  software: number | null;
  difference: number | null;
  unexplained: boolean;
  reviews: ReviewLink[];
  note: string | null;
};

export type CutoverRunRef = {
  id: string;
  slot: string;
  slotLabel: string;
  area: string;
  mode: string;
  sourceName: string;
  rowsRead: number;
  startedAt: string;
};

export type ChecklistItem = {
  id: string;
  label: string;
  count: number;
  href: string;
  detail: string;
};

export type CutoverReconcile = {
  runs: CutoverRunRef[];
  lines: ReconcileLine[];
  blocking: ChecklistItem[];
  openQueues: ChecklistItem[];
  shopifySyncEnabled: boolean;
  example: boolean;
  unexplainedCount: number;
};

type GapKey = {
  sourceKey: string;
  runId: string;
  dryRun: boolean;
  amountPaisa: number;
  orderNo: string | null;
};

type ImportReviewRow = {
  id: string;
  runId: string | null;
  area: string;
  issueCode: string;
  sourceKey: string;
  status: string;
};

type SkuReviewRow = {
  id: string;
  rawText: string;
  reason: string;
  status: string;
  sourceKey: string | null;
};

type CnReviewRow = {
  id: string;
  orderRef: string | null;
  reason: string;
  courier: string | null;
};

type OpeningReviewRow = {
  id: string;
  skuText: string;
  sourceKey: string;
  issue: string;
  status: string;
  location: string | null;
};

type CutoverBundle = {
  orders: { runId: string; dryRun: boolean; summary: OrderSourceSummary }[];
  shipments: { runId: string; dryRun: boolean; summary: ShipmentSourceSummary }[];
  returns: { runId: string; dryRun: boolean; summary: ReturnSourceSummary } | null;
  opening: { runId: string; dryRun: boolean; summary: OpeningSourceSummary } | null;
  payments: { runId: string; dryRun: boolean; summary: SettlementSourceSummary } | null;
  filled: Set<SlotId>;
  runs: CutoverRunRef[];
  example: boolean;
};

type SoftwareFigures = {
  ordersByStatus: Record<string, number>;
  salePaisa: number;
  codPaisa: number;
  shipmentsByCourier: Record<string, number>;
  scans: number;
  receipts: number;
  notFound: number;
  stock: { skuCode: string; location: string; qty: number }[];
  settlements: Record<string, SettlementLive>;
};

type SettlementLive = {
  statements: number;
  lines: number;
  netPaisa: number;
  codPaisa: number;
};

type ReviewBag = {
  imports: ImportReviewRow[];
  sku: SkuReviewRow[];
  cn: CnReviewRow[];
  opening: OpeningReviewRow[];
};

type QueueCounts = {
  openingReviewOpen: number;
  skuReviewOpen: number;
  cnReview: number;
  notFoundOpen: number;
  importReviewOpen: number;
  adjustmentsPending: number;
  shopifySyncEnabled: boolean;
  unmatchedSettlements: number;
};

export function parseViewerRole(value: string | undefined): string | null {
  if (!value) return null;
  const role = value.trim();
  if (!/^[a-z][a-z0-9_]*$/.test(role)) return null;
  return role;
}

export async function roleMayViewCutover(client: SqlClient, role: string): Promise<boolean> {
  const rows = await client.query<{ allowed: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM roles AS r
       JOIN role_permissions AS rp ON rp.role_id = r.id
       WHERE r.code = $1
         AND r.is_active
         AND rp.permission_code = $2
     ) AS allowed`,
    [role, CUTOVER_PERMISSION],
  );
  return rows.rows[0]?.allowed === true;
}

export async function readCutover(client: SqlClient): Promise<CutoverReconcile> {
  const runs = await client.query<{
    id: string;
    area: string;
    mode: string;
    source_name: string;
    rows_read: number;
    started_at: Date;
    dry_run_report: unknown;
  }>(`
    SELECT id::text AS id,
           area::text AS area,
           mode::text AS mode,
           source_name,
           rows_read,
           started_at,
           dry_run_report
    FROM import_runs
    WHERE status = 'finished'
      AND dry_run_report IS NOT NULL
    ORDER BY started_at DESC, id DESC
  `);
  const software = await loadSoftware(client);
  const reviews = await loadReviews(client);
  const queues = await loadQueues(client);

  const bundle = chooseRuns(runs.rows);
  return buildCutoverReconcile({ bundle, software, reviews, queues });
}

export function reconcileToCsv(reconcile: CutoverReconcile): string {
  const header = ["area", "line", "source", "software", "difference", "unexplained", "reviews"];
  const lines = reconcile.lines.map((line) =>
    [
      line.area,
      line.label,
      csvNumber(line.unit, line.source),
      csvNumber(line.unit, line.software),
      csvNumber(line.unit, line.difference),
      line.unexplained ? "yes" : "no",
      line.reviews.map((review) => `${review.queue} ${review.id} ${review.label}`).join("; "),
    ]
      .map(csvCell)
      .join(","),
  );
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function formatReconcileNumber(unit: "count" | "money", value: number | null): string {
  if (value === null) return "—";
  if (unit === "count") return String(value);
  const negative = value < 0;
  const abs = Math.abs(value);
  const text = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  return `${negative ? "-" : ""}${text}`;
}

type BuildInput = {
  bundle: CutoverBundle;
  software: SoftwareFigures;
  reviews: ReviewBag;
  queues: QueueCounts;
};

export function buildCutoverReconcile(input: BuildInput): CutoverReconcile {
  const lines: ReconcileLine[] = [];
  if (input.bundle.orders.length > 0) {
    lines.push(
      ...orderLines(
        input.bundle.orders,
        input.software,
        input.reviews,
        input.bundle.returns?.summary.orders_marked_returned ?? 0,
      ),
    );
  }
  if (input.bundle.shipments.length > 0) {
    lines.push(...shipmentLines(input.bundle.shipments, input.software, input.reviews));
  }
  if (input.bundle.returns) {
    lines.push(...returnLines(input.bundle.returns, input.software, input.reviews));
  }
  if (input.bundle.opening) {
    lines.push(...stockLines(input.bundle.opening, input.software, input.reviews));
  }
  if (input.bundle.payments) {
    lines.push(...paymentLines(input.bundle.payments, input.software, input.reviews));
  }

  const unexplainedCount = lines.filter((line) => line.unexplained).length;
  const missing = SLOTS.filter((slot) => !input.bundle.filled.has(slot.id));
  const blocking: ChecklistItem[] = [
    {
      id: "opening-review",
      label: "Opening stock review",
      count: input.queues.openingReviewOpen,
      href: "/stock#opening",
      detail:
        input.queues.openingReviewOpen === 0
          ? "No open opening-stock review rows."
          : "Open rows block Shopify stock sync. This screen does not turn the switch on.",
    },
    {
      id: "unexplained",
      label: "Unexplained differences",
      count: unexplainedCount,
      href: "/import/reconcile",
      detail:
        unexplainedCount === 0
          ? "Every compared line matches, or a review row covers the gap."
          : "A highlighted line is a difference no review row covers.",
    },
    ...missing.map((slot) => ({
      id: `missing:${slot.id}`,
      label: slot.label,
      count: 1,
      href: "/import",
      detail: "No finished import with source totals. This area is not compared.",
    })),
  ];

  const sync = input.queues.shopifySyncEnabled ? "on" : "off";
  blocking[0] = {
    ...blocking[0],
    detail: `${blocking[0].detail} Shopify stock sync is ${sync}.`,
  };

  const openQueues: ChecklistItem[] = [
    {
      id: "sku-review",
      label: "SKU review queue",
      count: input.queues.skuReviewOpen,
      href: "/products",
      detail: "Can stay open after go-live.",
    },
    {
      id: "cn-review",
      label: "Shipment CN review",
      count: input.queues.cnReview,
      href: "/dispatch",
      detail: "Duplicate CNs and unknown couriers. Can stay open after go-live.",
    },
    {
      id: "not-found",
      label: "Not-found scans",
      count: input.queues.notFoundOpen,
      href: "/returns#not-found",
      detail: "Can stay open after go-live.",
    },
    {
      id: "import-review",
      label: "Import review items",
      count: input.queues.importReviewOpen,
      href: "/import",
      detail: "Can stay open after go-live.",
    },
    {
      id: "adjustments",
      label: "Adjustments pending",
      count: input.queues.adjustmentsPending,
      href: "/stock/adjustments",
      detail: "Can stay open after go-live. Stock matches the count only after an adjustment is approved.",
    },
    {
      id: "unmatched-settlement",
      label: "Unmatched settlement lines",
      count: input.queues.unmatchedSettlements,
      href: "/payments#unmatched",
      detail: "CN on a courier statement with no shipment. Can stay open after go-live.",
    },
  ];

  return {
    runs: input.bundle.runs,
    lines,
    blocking,
    openQueues,
    shopifySyncEnabled: input.queues.shopifySyncEnabled,
    example: input.bundle.example,
    unexplainedCount,
  };
}

function paymentLines(
  run: { runId: string; dryRun: boolean; summary: SettlementSourceSummary },
  software: SoftwareFigures,
  reviews: ReviewBag,
): ReconcileLine[] {
  const summary = run.summary;
  const key = `${summary.courier_code}|${summary.account_no}|${summary.statement_ref}`;
  const live = software.settlements[key] ?? { statements: 0, lines: 0, netPaisa: 0, codPaisa: 0 };
  const netGaps = summary.line_gap.map((gap) => ({
    sourceKey: gap.source_key,
    runId: run.runId,
    dryRun: run.dryRun,
    amountPaisa: toPaisa(gap.net_pkr),
    orderNo: null,
  }));
  const codGaps = summary.line_gap.map((gap) => ({
    sourceKey: gap.source_key,
    runId: run.runId,
    dryRun: run.dryRun,
    amountPaisa: toPaisa(gap.cod_pkr),
    orderNo: null,
  }));
  const countGaps = summary.line_gap.map((gap) => ({
    sourceKey: gap.source_key,
    runId: run.runId,
    dryRun: run.dryRun,
    amountPaisa: 1,
    orderNo: null,
  }));
  const area = "Courier payments";
  return [
    {
      id: "payments:statements",
      area,
      label: `Statements · ${summary.courier_code} ${summary.statement_ref}`,
      unit: "count",
      source: summary.statements,
      software: live.statements,
      difference: summary.statements - live.statements,
      ...judgedFields(summary.statements, summary.expected_statements, live.statements, 0, []),
    },
    {
      id: "payments:lines",
      area,
      label: "Statement lines",
      unit: "count",
      source: summary.lines,
      software: live.lines,
      difference: summary.lines - live.lines,
      ...judgedFields(
        summary.lines,
        summary.expected_lines,
        live.lines,
        explainedUnits(countGaps, reviews, "courier_payments"),
        linksForGaps(countGaps, reviews, "courier_payments"),
      ),
    },
    moneyLine({
      id: "payments:net",
      area,
      label: "Statement net",
      source: toPaisa(summary.net_pkr),
      expected: toPaisa(summary.expected_net_pkr),
      software: live.netPaisa,
      reviews: linksForGaps(netGaps, reviews, "courier_payments"),
      explained: explainedMoney(netGaps, reviews, "courier_payments"),
    }),
    moneyLine({
      id: "payments:cod",
      area,
      label: "COD collected",
      source: toPaisa(summary.cod_pkr),
      expected: toPaisa(summary.expected_cod_pkr),
      software: live.codPaisa,
      reviews: linksForGaps(codGaps, reviews, "courier_payments"),
      explained: explainedMoney(codGaps, reviews, "courier_payments"),
    }),
  ];
}

function judgedFields(
  source: number,
  expected: number,
  software: number,
  explained: number,
  reviews: ReviewLink[],
): { unexplained: boolean; reviews: ReviewLink[]; note: string | null } {
  const judged = judge(source, expected, software, explained);
  return { unexplained: judged.unexplained, reviews, note: judged.note };
}

function orderLines(
  runs: { runId: string; dryRun: boolean; summary: OrderSourceSummary }[],
  software: SoftwareFigures,
  reviews: ReviewBag,
  markedReturned: number,
): ReconcileLine[] {
  const source = emptyOrderStatusCounts();
  const expected = emptyOrderStatusCounts();
  const gaps = new Map<OrderStatusKey, GapKey[]>();
  for (const key of ORDER_STATUS_KEYS) gaps.set(key, []);
  let saleSource = 0;
  let saleExpected = 0;
  let codSource = 0;
  let codExpected = 0;
  const saleGaps: GapKey[] = [];
  const codGaps: GapKey[] = [];

  for (const run of runs) {
    addCounts(source, run.summary.orders_by_status);
    addCounts(expected, run.summary.expected_by_status);
    saleSource += toPaisa(run.summary.sale_pkr);
    saleExpected += toPaisa(run.summary.expected_sale_pkr);
    codSource += toPaisa(run.summary.cod_pkr);
    codExpected += toPaisa(run.summary.expected_cod_pkr);
    for (const key of ORDER_STATUS_KEYS) {
      for (const sourceKey of run.summary.gap_keys_by_status[key] ?? []) {
        gaps.get(key)?.push({ sourceKey, runId: run.runId, dryRun: run.dryRun, amountPaisa: 1, orderNo: null });
      }
    }
    for (const gap of run.summary.sale_gap) {
      saleGaps.push({
        sourceKey: gap.source_key,
        runId: run.runId,
        dryRun: run.dryRun,
        amountPaisa: toPaisa(gap.amount_pkr),
        orderNo: null,
      });
    }
    for (const gap of run.summary.cod_gap) {
      codGaps.push({
        sourceKey: gap.source_key,
        runId: run.runId,
        dryRun: run.dryRun,
        amountPaisa: toPaisa(gap.amount_pkr),
        orderNo: null,
      });
    }
  }

  const lines: ReconcileLine[] = [];
  for (const key of ORDER_STATUS_KEYS) {
    if (key === "unmapped" && source[key] === 0 && (software.ordersByStatus[key] ?? 0) === 0) continue;
    const gap = gaps.get(key) ?? [];
    const landed = expected[key];
    let finalExpected = landed;
    if (key === "returned") finalExpected += markedReturned;
    if (key === "dispatched") finalExpected = Math.max(0, landed - markedReturned);
    const judged = judge(source[key], landed, software.ordersByStatus[key] ?? 0, explainedUnits(gap, reviews, "orders"), finalExpected);
    const moved =
      markedReturned > 0 && (key === "returned" || key === "dispatched") && source[key] !== (software.ordersByStatus[key] ?? 0);
    lines.push({
      id: `orders:status:${key}`,
      area: "Orders",
      label: `Orders · ${STATUS_LABEL[key]}`,
      unit: "count",
      source: source[key],
      software: software.ordersByStatus[key] ?? 0,
      difference: source[key] - (software.ordersByStatus[key] ?? 0),
      unexplained: judged.unexplained,
      reviews: linksForGaps(gap, reviews, "orders"),
      note:
        judged.note ??
        (moved && !judged.unexplained
          ? `${markedReturned} ${markedReturned === 1 ? "order was" : "orders were"} set to Returned by the returns import.`
          : null),
    });
  }
  lines.push(
    moneyLine({
      id: "orders:sale",
      area: "Orders",
      label: "Sale amount",
      source: saleSource,
      expected: saleExpected,
      software: software.salePaisa,
      reviews: linksForGaps(saleGaps, reviews, "orders"),
      explained: explainedMoney(saleGaps, reviews, "orders"),
    }),
  );
  lines.push(
    moneyLine({
      id: "orders:cod",
      area: "Orders",
      label: "COD amount",
      source: codSource,
      expected: codExpected,
      software: software.codPaisa,
      reviews: linksForGaps(codGaps, reviews, "orders"),
      explained: explainedMoney(codGaps, reviews, "orders"),
    }),
  );
  return lines;
}

function shipmentLines(
  runs: { runId: string; dryRun: boolean; summary: ShipmentSourceSummary }[],
  software: SoftwareFigures,
  reviews: ReviewBag,
): ReconcileLine[] {
  const buckets = new Map<string, { source: number; expected: number; gaps: GapKey[] }>();
  for (const run of runs) {
    for (const row of run.summary.by_courier) {
      const bucket = buckets.get(row.courier) ?? { source: 0, expected: 0, gaps: [] };
      bucket.source += row.count;
      bucket.expected += row.expected;
      for (const gap of row.gap_keys) {
        bucket.gaps.push({
          sourceKey: gap.source_key,
          runId: run.runId,
          dryRun: run.dryRun,
          amountPaisa: 1,
          orderNo: gap.order_no,
        });
      }
      buckets.set(row.courier, bucket);
    }
  }
  for (const courier of Object.keys(software.shipmentsByCourier)) {
    if (!buckets.has(courier)) buckets.set(courier, { source: 0, expected: 0, gaps: [] });
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([courier, bucket]) =>
      countLine({
        id: `shipments:courier:${courier}`,
        area: "Shipments",
        label: `Shipments · ${courier}`,
        source: bucket.source,
        expected: bucket.expected,
        software: software.shipmentsByCourier[courier] ?? 0,
        reviews: linksForShipmentGaps(bucket.gaps, reviews),
        explained: bucket.gaps.filter((gap) => linksForShipmentGaps([gap], reviews).length > 0).length,
      }),
    );
}

function returnLines(
  run: { runId: string; dryRun: boolean; summary: ReturnSourceSummary },
  software: SoftwareFigures,
  reviews: ReviewBag,
): ReconcileLine[] {
  const tag = (keys: string[]): GapKey[] =>
    keys.map((sourceKey) => ({ sourceKey, runId: run.runId, dryRun: run.dryRun, amountPaisa: 1, orderNo: null }));
  const scanGaps = tag(run.summary.scan_gap_keys);
  const receiptGaps = tag(run.summary.receipt_gap_keys);
  const notFoundGaps = tag(run.summary.not_found_gap_keys);
  return [
    countLine({
      id: "returns:scans",
      area: "Returns",
      label: "Returns scans",
      source: run.summary.scans,
      expected: run.summary.expected_scans,
      software: software.scans,
      reviews: linksForGaps(scanGaps, reviews, "returns"),
      explained: explainedUnits(scanGaps, reviews, "returns"),
    }),
    countLine({
      id: "returns:receipts",
      area: "Returns",
      label: "Return receipts",
      source: run.summary.receipts,
      expected: run.summary.expected_receipts,
      software: software.receipts,
      reviews: linksForGaps(receiptGaps, reviews, "returns"),
      explained: explainedUnits(receiptGaps, reviews, "returns"),
    }),
    countLine({
      id: "returns:not-found",
      area: "Returns",
      label: "Not-found scans",
      source: run.summary.not_found,
      expected: run.summary.expected_not_found,
      software: software.notFound,
      reviews: linksForGaps(notFoundGaps, reviews, "returns"),
      explained: explainedUnits(notFoundGaps, reviews, "returns"),
    }),
  ];
}

function stockLines(
  run: { runId: string; dryRun: boolean; summary: OpeningSourceSummary },
  software: SoftwareFigures,
  reviews: ReviewBag,
): ReconcileLine[] {
  const onHand = new Map<string, number>();
  for (const row of software.stock) onHand.set(stockKey(row.skuCode, row.location), row.qty);
  const covered = new Set<string>();
  const lines: ReconcileLine[] = [];

  for (const row of run.summary.lines) {
    const code = row.sku_code;
    const handKey = code ? stockKey(code, row.location) : null;
    if (handKey) covered.add(handKey);
    const softwareQty = handKey && onHand.has(handKey) ? (onHand.get(handKey) ?? 0) : handKey ? 0 : null;
    const numeric = row.quantity !== null && row.disposition !== "review";
    const reviewLinks = stockReviewLinks(row, run, reviews);
    if (!numeric) {
      lines.push({
        id: `stock:${row.source_key}`,
        area: "Stock",
        label: `Stock · ${row.sku} · ${row.location}`,
        unit: "count",
        source: null,
        software: softwareQty,
        difference: null,
        unexplained: reviewLinks.length === 0,
        reviews: reviewLinks,
        note: reviewLinks.length === 0 ? "This count row is not a number, and no review row explains it." : null,
      });
      continue;
    }
    const counted = row.quantity ?? 0;
    const live = softwareQty ?? 0;
    lines.push({
      id: `stock:${row.source_key}`,
      area: "Stock",
      label: `Stock · ${code ?? row.sku} · ${row.location}`,
      unit: "count",
      source: counted,
      software: live,
      difference: counted - live,
      unexplained: live !== counted,
      reviews: reviewLinks,
      note: live === counted ? null : "On hand does not match the physical count.",
    });
  }

  for (const row of software.stock) {
    const key = stockKey(row.skuCode, row.location);
    if (covered.has(key)) continue;
    lines.push({
      id: `stock:software:${key}`,
      area: "Stock",
      label: `Stock · ${row.skuCode} · ${row.location}`,
      unit: "count",
      source: null,
      software: row.qty,
      difference: null,
      unexplained: true,
      reviews: [],
      note: "On hand in the software and not on the physical count.",
    });
  }

  return lines.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

function countLine(input: {
  id: string;
  area: string;
  label: string;
  source: number;
  expected: number;
  software: number;
  reviews: ReviewLink[];
  explained: number;
}): ReconcileLine {
  const judged = judge(input.source, input.expected, input.software, input.explained);
  return {
    id: input.id,
    area: input.area,
    label: input.label,
    unit: "count",
    source: input.source,
    software: input.software,
    difference: input.source - input.software,
    unexplained: judged.unexplained,
    reviews: input.reviews,
    note: judged.note,
  };
}

function moneyLine(input: {
  id: string;
  area: string;
  label: string;
  source: number;
  expected: number;
  software: number;
  reviews: ReviewLink[];
  explained: number;
}): ReconcileLine {
  const judged = judge(input.source, input.expected, input.software, input.explained);
  return {
    id: input.id,
    area: input.area,
    label: input.label,
    unit: "money",
    source: input.source,
    software: input.software,
    difference: input.source - input.software,
    unexplained: judged.unexplained,
    reviews: input.reviews,
    note: judged.note,
  };
}

function judge(
  source: number,
  expected: number,
  software: number,
  explained: number,
  finalExpected = expected,
): { unexplained: boolean; note: string | null } {
  const importGap = source - expected;
  const liveMatches = software === finalExpected;
  const gapCovered = explained === importGap;
  if (liveMatches && gapCovered) return { unexplained: false, note: null };
  if (!gapCovered && !liveMatches) {
    return {
      unexplained: true,
      note: "No review row covers the source gap, and the live total is not what this import wrote.",
    };
  }
  if (!gapCovered) return { unexplained: true, note: "No review row covers this difference." };
  return {
    unexplained: true,
    note:
      importGap === 0
        ? "The live total is not what this import wrote."
        : "Review rows cover the source gap. The live total is still not what this import wrote.",
  };
}

function linksForGaps(gaps: GapKey[], reviews: ReviewBag, area: string): ReviewLink[] {
  const links: ReviewLink[] = [];
  const seen = new Set<string>();
  for (const gap of gaps) {
    for (const link of linksForOneGap(gap, reviews, area)) {
      const key = `${link.queue}:${link.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push(link);
    }
  }
  return links;
}

function linksForOneGap(gap: GapKey, reviews: ReviewBag, area: string): ReviewLink[] {
  const found = reviews.imports.filter((item) => item.area === area && item.sourceKey === gap.sourceKey);
  if (found.length > 0) {
    return found.map((item) => ({
      queue: "import_review_items",
      id: item.id,
      href: item.runId ? `/import/${item.runId}#reviews` : "/import",
      label: issueLabel(item.issueCode),
    }));
  }
  if (gap.dryRun) return [dryRunLink(gap)];
  return [];
}

function linksForShipmentGaps(gaps: GapKey[], reviews: ReviewBag): ReviewLink[] {
  const links: ReviewLink[] = [];
  const seen = new Set<string>();
  const push = (link: ReviewLink) => {
    const key = `${link.queue}:${link.id}:${link.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };
  for (const gap of gaps) {
    const own = linksForOneGap(gap, reviews, "shipments");
    if (own.length > 0) {
      for (const link of own) push(link);
      continue;
    }
    const cn = reviews.cn.filter((row) => gap.orderNo !== null && row.orderRef === gap.orderNo);
    if (cn.length > 0) {
      for (const row of cn) {
        push({
          queue: "shipment_cn_review",
          id: row.id,
          href: "/dispatch",
          label: issueLabel(row.reason),
        });
      }
      continue;
    }
    if (gap.dryRun) push(dryRunLink(gap));
  }
  return links;
}

function stockReviewLinks(
  row: OpeningSourceSummary["lines"][number],
  run: { runId: string; dryRun: boolean },
  reviews: ReviewBag,
): ReviewLink[] {
  const links: ReviewLink[] = [];
  const seen = new Set<string>();
  const push = (link: ReviewLink) => {
    const key = `${link.queue}:${link.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };
  for (const item of reviews.opening) {
    if (item.sourceKey !== row.source_key) continue;
    push({
      queue: "stock_opening_review",
      id: item.id,
      href: "/stock#opening",
      label: issueLabel(item.issue),
    });
  }
  for (const item of reviews.imports) {
    if (item.area !== "opening_stock" || item.sourceKey !== row.source_key) continue;
    push({
      queue: "import_review_items",
      id: item.id,
      href: item.runId ? `/import/${item.runId}#reviews` : "/import",
      label: issueLabel(item.issueCode),
    });
  }
  for (const item of reviews.sku) {
    if (item.sourceKey !== row.source_key) continue;
    push({
      queue: "sku_review_queue",
      id: item.id,
      href: "/products",
      label: issueLabel(item.reason),
    });
  }
  if (links.length === 0 && run.dryRun && row.issue_codes.length > 0) {
    push({
      queue: "stock_opening_review",
      id: run.runId,
      href: `/import/${run.runId}`,
      label: row.issue_codes.map((code) => issueLabel(code)).join(", "),
    });
  }
  return links;
}

function dryRunLink(gap: GapKey): ReviewLink {
  return {
    queue: "import_review_items",
    id: gap.runId,
    href: `/import/${gap.runId}`,
    label: "Recorded on the dry run",
  };
}

function explainedUnits(gaps: GapKey[], reviews: ReviewBag, area: string): number {
  return gaps.filter((gap) => linksForOneGap(gap, reviews, area).length > 0).length;
}

function explainedMoney(gaps: GapKey[], reviews: ReviewBag, area: string): number {
  let total = 0;
  for (const gap of gaps) {
    if (linksForOneGap(gap, reviews, area).length > 0) total += gap.amountPaisa;
  }
  return total;
}

function addCounts(into: OrderStatusCounts, add: OrderStatusCounts | undefined): void {
  if (!add) return;
  for (const key of ORDER_STATUS_KEYS) into[key] += add[key] ?? 0;
}

function stockKey(sku: string, location: string): string {
  return `${sku}\u0000${location}`;
}

function chooseRuns(
  rows: {
    id: string;
    area: string;
    mode: string;
    source_name: string;
    rows_read: number;
    started_at: Date | string;
    dry_run_report: unknown;
  }[],
): CutoverBundle {
  const picked = new Map<SlotId, (typeof rows)[number]>();
  for (const row of rows) {
    const slot = slotFor(row.area, row.dry_run_report);
    if (!slot || picked.has(slot)) continue;
    if (!summaryFor(slot, row.dry_run_report)) continue;
    picked.set(slot, row);
  }

  const bundle: CutoverBundle = {
    orders: [],
    shipments: [],
    returns: null,
    opening: null,
    payments: null,
    filled: new Set(picked.keys()),
    runs: [],
    example: false,
  };

  for (const slot of SLOTS) {
    const row = picked.get(slot.id);
    if (!row) continue;
    const startedAt = row.started_at instanceof Date ? row.started_at.toISOString() : new Date(row.started_at).toISOString();
    bundle.runs.push({
      id: row.id,
      slot: slot.id,
      slotLabel: slot.label,
      area: row.area,
      mode: row.mode,
      sourceName: row.source_name,
      rowsRead: row.rows_read,
      startedAt,
    });
    if (row.source_name.startsWith("EXAMPLE:")) bundle.example = true;
    const dryRun = row.mode === "dry_run";
    if (slot.id === "orders" || slot.id === "manual") {
      const summary = summaryFor(slot.id, row.dry_run_report);
      if (summary && "sale_pkr" in summary) bundle.orders.push({ runId: row.id, dryRun, summary });
    } else if (slot.id === "shipments" || slot.id === "shipments_manual") {
      const summary = summaryFor(slot.id, row.dry_run_report);
      if (summary && "by_courier" in summary) bundle.shipments.push({ runId: row.id, dryRun, summary });
    } else if (slot.id === "returns") {
      const summary = summaryFor(slot.id, row.dry_run_report);
      if (summary && "scans" in summary) bundle.returns = { runId: row.id, dryRun, summary };
    } else if (slot.id === "opening_stock") {
      const summary = summaryFor(slot.id, row.dry_run_report);
      if (summary && "lines" in summary && !("statement_ref" in summary)) {
        bundle.opening = { runId: row.id, dryRun, summary };
      }
    } else if (slot.id === "courier_payments") {
      const summary = summaryFor(slot.id, row.dry_run_report);
      if (summary && "statement_ref" in summary) bundle.payments = { runId: row.id, dryRun, summary };
    }
  }
  return bundle;
}

function slotFor(area: string, report: unknown): SlotId | null {
  if (area === "orders" && isOrderImportReport(report)) return report.kind === "manual" ? "manual" : "orders";
  if (area === "shipments" && isShipmentImportReport(report)) {
    return report.kind === "manual" ? "shipments_manual" : "shipments";
  }
  if (area === "returns" && isReturnImportReport(report)) return "returns";
  if (area === "opening_stock" && isOpeningStockReport(report)) return "opening_stock";
  if (area === "courier_payments" && isSettlementImportReport(report)) return "courier_payments";
  return null;
}

function summaryFor(
  slot: SlotId,
  report: unknown,
): OrderSourceSummary | ShipmentSourceSummary | ReturnSourceSummary | OpeningSourceSummary | SettlementSourceSummary | null {
  if ((slot === "orders" || slot === "manual") && isOrderImportReport(report)) return report.source_summary ?? null;
  if ((slot === "shipments" || slot === "shipments_manual") && isShipmentImportReport(report)) {
    return report.source_summary ?? null;
  }
  if (slot === "returns" && isReturnImportReport(report)) return report.source_summary ?? null;
  if (slot === "opening_stock" && isOpeningStockReport(report)) return report.source_summary ?? null;
  if (slot === "courier_payments" && isSettlementImportReport(report)) return report.source_summary;
  return null;
}

async function loadSoftware(client: SqlClient): Promise<SoftwareFigures> {
  const orders = await client.query<{ status: string; n: number }>(`
      SELECT status::text AS status, count(*)::int AS n
      FROM orders
      WHERE deleted_at IS NULL
      GROUP BY status
    `);
  const money = await client.query<{ sale: string; cod: string }>(`
      SELECT coalesce(sum(sale_amount), 0)::text AS sale,
             coalesce(sum(cod_amount), 0)::text AS cod
      FROM orders
      WHERE deleted_at IS NULL
    `);
  const shipments = await client.query<{ courier: string; n: number }>(`
      SELECT CASE
               WHEN s.delivery_method = 'hand_delivered' THEN 'Hand delivery'
               ELSE coalesce(c.name, 'No courier')
             END AS courier,
             count(*)::int AS n
      FROM shipments AS s
      LEFT JOIN couriers AS c ON c.id = s.courier_id
      GROUP BY 1
    `);
  const returns = await client.query<{ scans: number; receipts: number; not_found: number }>(`
      SELECT (SELECT count(*)::int FROM return_scans) AS scans,
             (SELECT count(*)::int FROM return_receipts) AS receipts,
             (
               SELECT count(*)::int
               FROM return_not_found_queue
               WHERE reason = 'no_shipment_for_cn'
             ) AS not_found
    `);
  const stock = await client.query<{ sku_code: string; location: string; qty: number }>(`
      SELECT s.sku_code, l.code AS location, sum(h.qty_on_hand)::int AS qty
      FROM stock_on_hand_by_location AS h
      JOIN skus AS s ON s.id = h.sku_id
      JOIN stock_locations AS l ON l.id = h.location_id
      GROUP BY s.sku_code, l.code
    `);

  const ordersByStatus: Record<string, number> = {};
  for (const row of orders.rows) ordersByStatus[row.status] = row.n;
  const shipmentsByCourier: Record<string, number> = {};
  for (const row of shipments.rows) shipmentsByCourier[row.courier] = row.n;
  const moneyRow = money.rows[0];
  const returnRow = returns.rows[0];
  return {
    ordersByStatus,
    salePaisa: toPaisa(moneyRow?.sale ?? "0"),
    codPaisa: toPaisa(moneyRow?.cod ?? "0"),
    shipmentsByCourier,
    scans: returnRow?.scans ?? 0,
    receipts: returnRow?.receipts ?? 0,
    notFound: returnRow?.not_found ?? 0,
    stock: stock.rows.map((row) => ({ skuCode: row.sku_code, location: row.location, qty: row.qty })),
    settlements: await loadSettlementTotals(client),
  };
}

async function loadSettlementTotals(client: SqlClient): Promise<Record<string, SettlementLive>> {
  const rows = await client.query<{
    courier: string;
    account_no: string;
    statement_ref: string;
    net: string;
    lines: number;
    cod: string;
  }>(`
    SELECT c.code AS courier,
           a.account_no,
           st.statement_ref,
           st.net_payable::text AS net,
           count(l.id) FILTER (WHERE NOT l.is_void)::int AS lines,
           coalesce(sum(l.cod_collected) FILTER (WHERE NOT l.is_void), 0)::text AS cod
    FROM courier_settlements AS st
    JOIN couriers AS c ON c.id = st.courier_id
    JOIN courier_accounts AS a ON a.id = st.courier_account_id
    LEFT JOIN settlement_lines AS l ON l.settlement_id = st.id
    WHERE st.status <> 'voided'
    GROUP BY c.code, a.account_no, st.statement_ref, st.net_payable, st.id
  `);
  const totals: Record<string, SettlementLive> = {};
  for (const row of rows.rows) {
    totals[`${row.courier}|${row.account_no}|${row.statement_ref}`] = {
      statements: 1,
      lines: row.lines,
      netPaisa: toPaisa(row.net),
      codPaisa: toPaisa(row.cod),
    };
  }
  return totals;
}

async function loadReviews(client: SqlClient): Promise<ReviewBag> {
  const imports = await client.query<{
      id: string;
      run_id: string | null;
      area: string;
      issue_code: string;
      source_key: string;
      status: string;
    }>(`
      SELECT id::text AS id,
             import_run_id::text AS run_id,
             area::text AS area,
             issue_code,
             source_key,
             status::text AS status
      FROM import_review_items
    `);
  const sku = await client.query<{ id: string; raw_text: string; reason: string; status: string; source_key: string | null }>(`
      SELECT q.id::text AS id,
             q.raw_text,
             q.reason::text AS reason,
             q.status::text AS status,
             l.source_key
      FROM sku_review_queue AS q
      LEFT JOIN import_row_links AS l
        ON l.target_table = 'sku_review_queue'
       AND l.target_id = q.id
    `);
  const cn = await client.query<{ id: string; order_ref: string | null; reason: string; courier: string | null }>(`
      SELECT r.id::text AS id,
             r.order_ref,
             r.reason,
             c.name AS courier
      FROM shipment_cn_review AS r
      LEFT JOIN couriers AS c ON c.id = r.courier_id
    `);
  const opening = await client.query<{
      id: string;
      sku_text: string;
      source_key: string;
      issue: string;
      status: string;
      location: string | null;
    }>(`
      SELECT r.id::text AS id,
             r.sheet_sku_text AS sku_text,
             r.source_key,
             r.issue::text AS issue,
             r.status::text AS status,
             l.code AS location
      FROM stock_opening_review AS r
      LEFT JOIN stock_locations AS l ON l.id = r.location_id
    `);

  return {
    imports: imports.rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      area: row.area,
      issueCode: row.issue_code,
      sourceKey: row.source_key,
      status: row.status,
    })),
    sku: sku.rows.map((row) => ({
      id: row.id,
      rawText: row.raw_text,
      reason: row.reason,
      status: row.status,
      sourceKey: row.source_key,
    })),
    cn: cn.rows.map((row) => ({
      id: row.id,
      orderRef: row.order_ref,
      reason: row.reason,
      courier: row.courier,
    })),
    opening: opening.rows.map((row) => ({
      id: row.id,
      skuText: row.sku_text,
      sourceKey: row.source_key,
      issue: row.issue,
      status: row.status,
      location: row.location,
    })),
  };
}

async function loadQueues(client: SqlClient): Promise<QueueCounts> {
  const rows = await client.query<{
    opening_review_open: number;
    sku_review_open: number;
    cn_review: number;
    not_found_open: number;
    import_review_open: number;
    adjustments_pending: number;
    unmatched_settlements: number;
    shopify_sync: string | null;
  }>(`
    SELECT
      (SELECT count(*)::int FROM stock_opening_review WHERE status = 'open') AS opening_review_open,
      (SELECT count(*)::int FROM sku_review_queue WHERE status = 'open') AS sku_review_open,
      (SELECT count(*)::int FROM shipment_cn_review) AS cn_review,
      (SELECT count(*)::int FROM return_not_found_queue WHERE status = 'open') AS not_found_open,
      (SELECT count(*)::int FROM import_review_items WHERE status = 'open') AS import_review_open,
      (SELECT count(*)::int FROM settlement_unmatched_queue WHERE status = 'unmatched') AS unmatched_settlements,
      (
        SELECT count(*)::int
        FROM stock_movements
        WHERE movement_type = 'adjustment' AND approval_status = 'pending'
      ) AS adjustments_pending,
      (SELECT value FROM app_settings WHERE key = 'shopify_inventory_sync_enabled') AS shopify_sync
  `);
  const row = rows.rows[0];
  return {
    openingReviewOpen: row?.opening_review_open ?? 0,
    skuReviewOpen: row?.sku_review_open ?? 0,
    cnReview: row?.cn_review ?? 0,
    notFoundOpen: row?.not_found_open ?? 0,
    importReviewOpen: row?.import_review_open ?? 0,
    adjustmentsPending: row?.adjustments_pending ?? 0,
    unmatchedSettlements: row?.unmatched_settlements ?? 0,
    shopifySyncEnabled: row?.shopify_sync === "true",
  };
}

function csvNumber(unit: "count" | "money", value: number | null): string {
  if (value === null) return "";
  return formatReconcileNumber(unit, value);
}

function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

function toPaisa(amount: string): number {
  const trimmed = amount.trim();
  const negative = trimmed.startsWith("-");
  const [whole, frac = ""] = trimmed.replace("-", "").split(".");
  const paisa = Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
  return negative ? -paisa : paisa;
}
