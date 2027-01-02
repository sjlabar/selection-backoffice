import path from "node:path";
import { OWNER_ACTOR_EMAIL } from "@/lib/actors";
import { normalizeCn } from "@/lib/cn";
import {
  canonicalCourierCode,
  cnKey,
  cnPatternWarns,
  historyShipmentStatus,
  mapCourierText,
  pickCourierAccount,
  shipmentSourceCourier,
  type ShipmentStatusName,
} from "@/lib/courier-sheet";
import { headerKey, parseMoney } from "@/lib/import-skus";
import {
  SHIPMENT_STOCK_NOTE,
  emptyShipmentChecks,
  outcomeLanded,
  type ImportMode,
  type OrderImportKind,
  type RowOutcome,
  type ShipmentCourierSummary,
  type ShipmentImportChecks,
  type ShipmentImportReport,
  type ShipmentReviewRow,
} from "@/lib/import-report";
import {
  IMPORT_LOCK_KEY,
  contentSha256,
  errorText,
  resolveExampleFlag,
  resolveSourceName,
  type SqlClient,
} from "@/lib/import-run";
import {
  defaultOrderSourceName,
  mapOrderHeaders,
  orderRowsFromSheet,
  orderSourceKey,
  type OrderSheetRow,
} from "@/lib/import-orders";
import type { SheetOrderStatus } from "@/lib/sheet-status";
import { refreshImportedDatesForOrders } from "@/lib/import-dates";
import {
  APPLY_FAILED,
  applyFailedDetail,
  tryImportSavepoint,
  withImportSavepoint,
} from "@/lib/import-apply";
import { closeAutoResolvedReviews, reportMissingFromSheet, updateLinkHashes } from "@/lib/import-reapply";
import { ImportFileError, readLocalExport } from "@/lib/spreadsheet";

const ISSUE_DETAIL: Record<string, string> = {
  duplicate_cn:
    "This CN is already on another parcel for the same courier. The row was not imported. It is on the CN review list.",
  unknown_courier:
    "The courier is Other or not in the courier list. No courier was created. The row was not imported.",
  cn_without_courier: "The row has a CN and no courier. It was not imported.",
  missing_cn:
    "The order is dispatched or further along and has no CN. Prepaid orders can stay CN-pending. This row was not imported.",
  hand_delivery_has_cn: "Hand delivery has no CN. This row was not imported.",
  order_not_imported:
    "This sheet row has no imported order to link. Run the orders import first, or clear the review on that order. No shipment was created.",
  order_already_shipped: "This order already has an active shipment. A second parcel was not created.",
  cn_pattern_warning: "The CN does not match this courier's usual pattern. It was imported anyway. The pattern is a warning.",
  changed_since_last_import:
    "This source key was imported before with different cell values. A new CN creates the parcel. A CN correction updates an unsettled import parcel that has no API tracking or booking. Other changes stay on this review list.",
  courier_without_cn: "The courier is filled and the CN is blank, and the order is not dispatched. No shipment was created.",
  cn_locked:
    "The CN changed, but the parcel is settled or already has API tracking or booking data. The stored CN was left as it is.",
  human_edited:
    "A person already booked, tracked, or settled this parcel in the app. The sheet change was not applied.",
  missing_from_sheet:
    "This source key was imported earlier and is not in this sheet export. The stored row was left as it is. Nothing was deleted.",
};

type FlagReason = "duplicate_cn" | "unknown_courier" | "cn_without_courier" | "missing_cn";

export type LinkedOrder = {
  orderId: string;
  orderNo: string;
  status: SheetOrderStatus;
  paymentMode: "cod" | "bank_prepaid";
  courierReturned: boolean;
  codAmount: string;
  orderDate: string;
};

export type CourierRecord = {
  id: string;
  code: string;
  pattern: string | null;
  accounts: { id: string; prefix: string | null }[];
};

export type StoredShipment = {
  shipmentId: string;
  orderId: string;
  cn: string | null;
  courierCode: string | null;
  bookingSource: string;
  locked: boolean;
  settled: boolean;
  trackingOwned: boolean;
};

export type ShipmentPlanExisting = {
  kind: OrderImportKind;
  example: boolean;
  links: ReadonlyMap<string, string>;
  ordersBySourceKey: ReadonlyMap<string, LinkedOrder>;
  couriersByCode: ReadonlyMap<string, CourierRecord>;
  takenCn: ReadonlySet<string>;
  ordersWithShipment: ReadonlySet<string>;
  storedShipments?: ReadonlyMap<string, StoredShipment>;
};

export type PlannedShipmentRow = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: RowOutcome | "no_parcel";
  issueCodes: string[];
  detail: string | null;
  orderNo: string | null;
  orderId: string | null;
  courier: string;
  cn: string;
  cnNorm: string | null;
  courierStatusRaw: string;
  courierCode: string | null;
  flagCourierCode: string | null;
  courierId: string | null;
  accountId: string | null;
  deliveryMethod: "courier" | "hand_delivered";
  status: ShipmentStatusName | null;
  cnPending: boolean;
  handNote: string | null;
  city: string;
  bookedAt: string | null;
  flagReason: FlagReason | null;
  sheetCod: string | null;
  importCod: string | null;
};

export type ShipmentImportResult = {
  runId: string;
  mode: ImportMode;
  status: "finished" | "failed";
  sourceName: string;
  rowsRead: number;
  rowsImported: number;
  rowsUnchanged: number;
  rowsChanged: number;
  rowsToReview: number;
  rowsError: number;
  report: ShipmentImportReport | null;
  errorSummary: string | null;
};

export type RunShipmentImportOptions = {
  filePath: string;
  kind?: OrderImportKind;
  mode?: ImportMode;
  sourceName?: string;
  ordersSourceName?: string;
  snapshotTakenAt?: Date;
  example?: boolean;
  sheetName?: string;
  reportMissing?: boolean;
  manageTransaction?: boolean;
};

const ORDER_STATUSES = new Set<SheetOrderStatus>(["placed", "confirmed", "dispatched", "delivered", "returned", "cancelled"]);

export function defaultShipmentSourceName(kind: OrderImportKind): string {
  return kind === "orders" ? "master sheet / Orders / shipments" : "master sheet / Manual Orders / shipments";
}

function canonicalCells(cells: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(cells)) {
    const header = headerKey(key);
    if (header === "") continue;
    out[header] = value.trim();
  }
  return out;
}

function detailFor(codes: string[]): string | null {
  const lines = codes.map((code) => ISSUE_DETAIL[code]).filter((line): line is string => line !== undefined);
  return lines.length > 0 ? lines.join(" ") : null;
}

function toPaisa(amount: string): number {
  const negative = amount.startsWith("-");
  const [whole, frac = ""] = amount.replace("-", "").split(".");
  return (negative ? -1 : 1) * (Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2)));
}

function fromPaisa(paisa: number): string {
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  return `${negative ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function sheetCod(row: OrderSheetRow): string | null {
  const money = parseMoney(row.codRaw);
  return money.ok ? money.amount : null;
}

function needsParcel(order: LinkedOrder): boolean {
  return order.status === "dispatched" || order.status === "delivered" || order.status === "returned" || order.courierReturned;
}

function trackingRaw(kind: OrderImportKind, row: OrderSheetRow): string {
  return kind === "orders" ? row.secondaryStatusRaw : row.statusRaw;
}

function handNoteFor(row: OrderSheetRow): string {
  const notes = row.notesRaw.trim();
  return notes === "" ? "Hand delivered" : notes;
}

export function planShipmentSheet(rows: OrderSheetRow[], existing: ShipmentPlanExisting): PlannedShipmentRow[] {
  const keySeen = new Map<string, number>();
  const claimed = new Set(existing.takenCn);
  const planned: PlannedShipmentRow[] = [];

  for (const row of rows) {
    const sourceKey = orderSourceKey(existing.kind, row.sheetRow, row.orderNo, keySeen);
    const order = existing.ordersBySourceKey.get(sourceKey) ?? null;
    const plannedRow = blankPlan(row, existing.kind, sourceKey, order);
    const previous = existing.links.get(sourceKey);
    if (previous !== undefined && previous === plannedRow.contentSha256) {
      plannedRow.outcome = "unchanged";
      plannedRow.issueCodes = [];
      plannedRow.detail = null;
      plannedRow.orderNo = order?.orderNo ?? plannedRow.orderNo;
      planned.push(plannedRow);
      continue;
    }
    const stored = order ? existing.storedShipments?.get(order.orderId) : undefined;
    if (previous !== undefined && previous !== plannedRow.contentSha256 && stored) {
      plannedRow.cnNorm = normalizeCn(plannedRow.cn);
      const mapped = mapCourierText(plannedRow.courier);
      plannedRow.orderId = stored.orderId;
      if (stored.locked) {
        plannedRow.outcome = "changed";
        plannedRow.issueCodes = ["human_edited"];
        plannedRow.detail = ISSUE_DETAIL.human_edited;
      } else if (
        plannedRow.cnNorm &&
        stored.cn &&
        plannedRow.cnNorm !== stored.cn &&
        (stored.settled || stored.trackingOwned || order?.status === "dispatched" || order?.status === "delivered" || order?.status === "returned")
      ) {
        plannedRow.outcome = "changed";
        plannedRow.issueCodes = ["changed_since_last_import"];
        plannedRow.detail = `CN changed from ${stored.cn} to ${plannedRow.cnNorm} after dispatch, tracking, or settlement. The stored CN was left as it is.`;
      } else if (plannedRow.cnNorm && stored.cn && plannedRow.cnNorm !== stored.cn) {
        const courierCode = mapped.kind === "courier" ? mapped.code : stored.courierCode;
        const key = courierCode && plannedRow.cnNorm ? cnKey(courierCode, plannedRow.cnNorm) : null;
        if (key && claimed.has(key) && stored.cn !== plannedRow.cnNorm) {
          plannedRow.outcome = "changed";
          plannedRow.issueCodes = ["duplicate_cn"];
          plannedRow.detail = detailFor(plannedRow.issueCodes);
        } else {
          plannedRow.outcome = "applied";
          plannedRow.issueCodes = [];
          plannedRow.detail = "CN correction";
          plannedRow.courierCode = courierCode;
          if (mapped.kind === "courier") {
            const courier = existing.couriersByCode.get(mapped.code);
            plannedRow.courierId = courier?.id ?? null;
            plannedRow.accountId = courier ? pickCourierAccount(courier.accounts, plannedRow.cnNorm) : null;
          }
          if (key) claimed.add(key);
        }
      } else if (!stored.cn && plannedRow.cnNorm) {
        plannedRow.outcome = "applied";
        plannedRow.detail = "CN added";
        plannedRow.cnPending = false;
      } else {
        plannedRow.outcome = "applied";
        plannedRow.issueCodes = [];
        plannedRow.detail = "Sheet text changed. The parcel CN is unchanged.";
      }
      plannedRow.orderNo = order?.orderNo ?? plannedRow.orderNo;
      planned.push(plannedRow);
      continue;
    }
    decide(plannedRow, row, order, existing, claimed);
    if (previous !== undefined && previous !== plannedRow.contentSha256) {
      plannedRow.outcome = plannedRow.outcome === "imported" || plannedRow.outcome === "imported_with_flag" ? "applied" : "changed";
      if (plannedRow.outcome === "changed" && plannedRow.issueCodes.length === 0) {
        plannedRow.issueCodes = ["changed_since_last_import"];
        plannedRow.detail = detailFor(plannedRow.issueCodes);
      }
    }
    planned.push(plannedRow);
  }
  return planned;
}

function blankPlan(row: OrderSheetRow, kind: OrderImportKind, sourceKey: string, order: LinkedOrder | null): PlannedShipmentRow {
  return {
    sheetRow: row.sheetRow,
    sourceKey,
    contentSha256: contentSha256(canonicalCells(row.cells)),
    outcome: "review",
    issueCodes: [],
    detail: null,
    orderNo: order?.orderNo ?? (row.orderNo === "" ? null : row.orderNo),
    orderId: order?.orderId ?? null,
    courier: row.courier,
    cn: row.cn,
    cnNorm: null,
    courierStatusRaw: trackingRaw(kind, row),
    courierCode: null,
    flagCourierCode: null,
    courierId: null,
    accountId: null,
    deliveryMethod: "courier",
    status: null,
    cnPending: false,
    handNote: null,
    city: row.city,
    bookedAt: order ? `${order.orderDate}T00:00:00+05:00` : null,
    flagReason: null,
    sheetCod: sheetCod(row),
    importCod: null,
  };
}

function decide(
  plannedRow: PlannedShipmentRow,
  row: OrderSheetRow,
  order: LinkedOrder | null,
  existing: ShipmentPlanExisting,
  claimed: Set<string>,
): void {
  const mapped = mapCourierText(plannedRow.courier);
  plannedRow.cnNorm = normalizeCn(plannedRow.cn);

  if (mapped.kind === "hand") {
    decideHand(plannedRow, row, order, existing);
    return;
  }
  if (mapped.kind === "other" || mapped.kind === "unknown") {
    plannedRow.issueCodes = ["unknown_courier"];
    plannedRow.flagReason = "unknown_courier";
    plannedRow.flagCourierCode = mapped.kind === "other" ? "other" : plannedRow.courier.trim().toLowerCase();
    finishReview(plannedRow);
    return;
  }
  if (mapped.kind === "blank" && plannedRow.cnNorm) {
    plannedRow.issueCodes = ["cn_without_courier"];
    plannedRow.flagReason = "cn_without_courier";
    finishReview(plannedRow);
    return;
  }
  if (mapped.kind === "blank" && !plannedRow.cnNorm) {
    if (order && needsParcel(order)) {
      plannedRow.issueCodes = ["missing_cn"];
      plannedRow.flagReason = "missing_cn";
      finishReview(plannedRow);
      return;
    }
    plannedRow.outcome = "no_parcel";
    plannedRow.issueCodes = [];
    return;
  }
  if (mapped.kind !== "courier") {
    plannedRow.issueCodes = ["unknown_courier"];
    plannedRow.flagReason = "unknown_courier";
    finishReview(plannedRow);
    return;
  }

  const courier = existing.couriersByCode.get(mapped.code);
  if (!courier) {
    plannedRow.issueCodes = ["unknown_courier"];
    plannedRow.flagReason = "unknown_courier";
    plannedRow.flagCourierCode = mapped.code;
    finishReview(plannedRow);
    return;
  }
  plannedRow.courierCode = courier.code;
  plannedRow.courierId = courier.id;
  plannedRow.flagCourierCode = courier.code;

  if (!plannedRow.cnNorm) {
    if (!order) {
      plannedRow.issueCodes = ["order_not_imported"];
      finishReview(plannedRow);
      return;
    }
    if (needsParcel(order) && order.paymentMode === "bank_prepaid") {
      accept(plannedRow, order, courier, existing, true);
      return;
    }
    if (needsParcel(order)) {
      plannedRow.issueCodes = ["missing_cn"];
      plannedRow.flagReason = "missing_cn";
      finishReview(plannedRow);
      return;
    }
    plannedRow.outcome = "no_parcel";
    plannedRow.issueCodes = ["courier_without_cn"];
    return;
  }

  const key = cnKey(courier.code, plannedRow.cnNorm);
  if (claimed.has(key)) {
    plannedRow.issueCodes = ["duplicate_cn"];
    plannedRow.flagReason = "duplicate_cn";
    finishReview(plannedRow);
    return;
  }
  if (!order) {
    plannedRow.issueCodes = ["order_not_imported"];
    finishReview(plannedRow);
    return;
  }
  if (existing.ordersWithShipment.has(order.orderId)) {
    plannedRow.issueCodes = ["order_already_shipped"];
    finishReview(plannedRow);
    return;
  }
  claimed.add(key);
  accept(plannedRow, order, courier, existing, false);
}

function decideHand(
  plannedRow: PlannedShipmentRow,
  row: OrderSheetRow,
  order: LinkedOrder | null,
  existing: ShipmentPlanExisting,
): void {
  if (plannedRow.cnNorm) {
    plannedRow.issueCodes = ["hand_delivery_has_cn"];
    finishReview(plannedRow);
    return;
  }
  if (!order) {
    plannedRow.issueCodes = ["order_not_imported"];
    finishReview(plannedRow);
    return;
  }
  if (existing.ordersWithShipment.has(order.orderId)) {
    plannedRow.issueCodes = ["order_already_shipped"];
    finishReview(plannedRow);
    return;
  }
  plannedRow.deliveryMethod = "hand_delivered";
  plannedRow.status = historyShipmentStatus({
    orderStatus: order.status,
    trackingRaw: plannedRow.courierStatusRaw,
    courierReturned: order.courierReturned,
  });
  plannedRow.handNote = handNoteFor(row);
  plannedRow.outcome = "imported";
  plannedRow.importCod = order.codAmount;
  plannedRow.detail = null;
}

function accept(
  plannedRow: PlannedShipmentRow,
  order: LinkedOrder,
  courier: CourierRecord,
  existing: ShipmentPlanExisting,
  cnPending: boolean,
): void {
  if (existing.ordersWithShipment.has(order.orderId)) {
    plannedRow.issueCodes = ["order_already_shipped"];
    finishReview(plannedRow);
    return;
  }
  plannedRow.accountId = pickCourierAccount(courier.accounts, plannedRow.cnNorm);
  plannedRow.cnPending = cnPending;
  plannedRow.status = historyShipmentStatus({
    orderStatus: order.status,
    trackingRaw: plannedRow.courierStatusRaw,
    courierReturned: order.courierReturned,
  });
  const flags: string[] = [];
  if (!cnPending && cnPatternWarns(courier.pattern, plannedRow.cnNorm)) flags.push("cn_pattern_warning");
  plannedRow.issueCodes = flags;
  plannedRow.outcome = flags.length > 0 ? "imported_with_flag" : "imported";
  plannedRow.importCod = order.codAmount;
  plannedRow.detail = detailFor(flags);
}

function finishReview(plannedRow: PlannedShipmentRow): void {
  plannedRow.outcome = "review";
  plannedRow.detail = detailFor(plannedRow.issueCodes);
}

export function buildShipmentReport(rows: PlannedShipmentRow[], kind: OrderImportKind): ShipmentImportReport {
  const outcomes = { imported: 0, imported_with_flag: 0, unchanged: 0, changed: 0, applied: 0, skipped_for_review: 0, review: 0, error: 0, no_parcel: 0 };
  const checks = emptyShipmentChecks();
  let sourceCod = 0;
  let importCod = 0;
  const reviewRows: ShipmentReviewRow[] = [];
  const byCourier = new Map<string, ShipmentCourierSummary>();

  for (const row of rows) {
    outcomes[row.outcome] += 1;
    if (row.outcome === "changed") outcomes.skipped_for_review += 1;
    for (const code of row.issueCodes) {
      if (code in checks) checks[code as keyof ShipmentImportChecks] += 1;
    }
    if (row.outcome === "no_parcel") checks.no_parcel += 1;
    if (row.sheetCod) sourceCod += toPaisa(row.sheetCod);
    if ((row.outcome === "imported" || row.outcome === "imported_with_flag") && row.importCod) {
      importCod += toPaisa(row.importCod);
    }
    if (row.outcome !== "no_parcel") {
      const courier = shipmentSourceCourier(row);
      const bucket = byCourier.get(courier) ?? { courier, count: 0, expected: 0, gap_keys: [] };
      bucket.count += 1;
      if (outcomeLanded(row.outcome)) bucket.expected += 1;
      else bucket.gap_keys.push({ source_key: row.sourceKey, order_no: row.orderNo });
      byCourier.set(courier, bucket);
    }
    if (row.outcome === "imported_with_flag" || row.outcome === "changed" || row.outcome === "review" || row.outcome === "error") {
      reviewRows.push({
        sheetRow: row.sheetRow,
        sourceKey: row.sourceKey,
        outcome: row.outcome,
        orderNo: row.orderNo,
        issueCodes: row.issueCodes,
        detail: row.detail,
        courier: row.courier,
        cn: row.cn,
        courierStatusRaw: row.courierStatusRaw,
      });
    }
  }

  return {
    area: "shipments",
    kind,
    stockNote: SHIPMENT_STOCK_NOTE,
    outcomes,
    totals: {
      cod_pkr_source: fromPaisa(sourceCod),
      cod_pkr_would_import: fromPaisa(importCod),
      shipments_would_import: outcomes.imported + outcomes.imported_with_flag,
    },
    checks,
    reviewRows,
    source_summary: {
      rows_read: rows.length,
      by_courier: [...byCourier.values()].sort((a, b) => a.courier.localeCompare(b.courier)),
    },
  };
}

export async function runShipmentImport(client: SqlClient, options: RunShipmentImportOptions): Promise<ShipmentImportResult> {
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const kind = options.kind ?? "orders";
  const sourceName = resolveSourceName(options.sourceName?.trim() || defaultShipmentSourceName(kind), example);
  const ordersSourceName = options.ordersSourceName?.trim() || resolveSourceName(defaultOrderSourceName(kind), example);
  const snapshot = options.snapshotTakenAt ?? new Date();
  const mode = options.mode ?? "dry_run";
  const own = options.manageTransaction !== false;

  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, {
      file,
      example,
      sourceName,
      ordersSourceName,
      snapshot,
      mode,
      kind,
      reportMissing: options.reportMissing === true,
    });
    if (own) await client.query("COMMIT");
    return result;
  } catch (error) {
    if (!own) throw error;
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one to report.
    }
    try {
      return await insertFailedRun(client, { file, sourceName, snapshot, mode, error });
    } catch {
      throw error;
    }
  }
}

type LoadedFile = Awaited<ReturnType<typeof readLocalExport>>;

async function runInside(
  client: SqlClient,
  input: {
    file: LoadedFile;
    example: boolean;
    sourceName: string;
    ordersSourceName: string;
    snapshot: Date;
    mode: ImportMode;
    kind: OrderImportKind;
    reportMissing: boolean;
  },
): Promise<ShipmentImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('shipments', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, startedBy],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const headers = mapOrderHeaders(input.file.headers);
  if (!headers.ok) {
    return finishRun(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      status: "failed",
      report: null,
      errorSummary: headers.error,
      rowsRead: 0,
    });
  }

  const stockBefore = await tableCount(client, "stock_movements");
  const sheetsBefore = await tableCount(client, "loadsheets");
  const couriersBefore = await tableCount(client, "couriers");
  const syncBefore = await tableCount(client, "shopify_inventory_sync");
  const sheetRows = orderRowsFromSheet(input.file.rows, headers, input.kind);
  const existing = await loadExisting(client, input.sourceName, input.ordersSourceName, input.kind, input.example);
  const planned = planShipmentSheet(sheetRows, existing);

  await withImportSavepoint(client, "shipment_import_writes", async () => {
    for (const row of planned) {
      if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
        const applied = await tryImportSavepoint(client, "shipment_import_row", async () => {
          await applyShipment(client, { runId, sourceName: input.sourceName, row, example: input.example, startedBy });
        });
        if (!applied.ok) markShipmentApplyFailed(row, applied.error);
      } else if (row.outcome === "applied") {
        const stored = row.orderId ? existing.storedShipments?.get(row.orderId) : undefined;
        const applied = await tryImportSavepoint(client, "shipment_import_row", async () => {
          if (stored) {
            await applyShipmentCorrection(client, { row, stored, snapshot: input.snapshot });
            await updateLinkHashes(client, input.sourceName, row.sourceKey, row.contentSha256);
            await closeAutoResolvedReviews(client, {
              area: "shipments",
              sourceName: input.sourceName,
              sourceKey: row.sourceKey,
            });
          } else {
            await applyShipment(client, { runId, sourceName: input.sourceName, row, example: input.example, startedBy });
            await updateLinkHashes(client, input.sourceName, row.sourceKey, row.contentSha256);
          }
        });
        if (!applied.ok) markShipmentApplyFailed(row, applied.error);
      } else if (row.outcome === "review" || row.outcome === "changed") {
        await applyReview(client, { runId, sourceName: input.sourceName, row, example: input.example });
      }
    }
    if (input.reportMissing) {
      await reportMissingFromSheet(client, {
        runId,
        sourceName: input.sourceName,
        area: "shipments",
        seen: new Set(planned.map((row) => row.sourceKey)),
      });
    }
    const touched = [...existing.ordersBySourceKey.values()].map((order) => order.orderId);
    await refreshImportedDatesForOrders(client, touched);
    const stockAfter = await tableCount(client, "stock_movements");
    const sheetsAfter = await tableCount(client, "loadsheets");
    const couriersAfter = await tableCount(client, "couriers");
    const syncAfter = await tableCount(client, "shopify_inventory_sync");
    if (stockAfter !== stockBefore) {
      throw new Error("Shipment import posted a stock movement. History imports do not move stock.");
    }
    if (sheetsAfter !== sheetsBefore) {
      throw new Error("Shipment import handed over a loadsheet. History sets the shipment status directly.");
    }
    if (couriersAfter !== couriersBefore) {
      throw new Error("Shipment import created a courier. Unknown couriers stay on the review list.");
    }
    if (syncAfter !== syncBefore) {
      throw new Error("Shipment import queued a Shopify stock push. The push stays off.");
    }
    if (input.mode === "dry_run") {
      throw new DryRunRollback();
    }
  }).catch((error: unknown) => {
    if (error instanceof DryRunRollback) return;
    throw error;
  });

  if (input.mode === "apply") {
    for (const row of planned) {
      if (row.outcome === "error") {
        await applyReview(client, { runId, sourceName: input.sourceName, row, example: input.example });
      }
    }
  }

  const report = buildShipmentReport(planned, input.kind);
  return finishRun(client, {
    runId,
    mode: input.mode,
    sourceName: input.sourceName,
    status: "finished",
    report,
    errorSummary: null,
    rowsRead: planned.length,
  });
}

async function loadExisting(
  client: SqlClient,
  sourceName: string,
  ordersSourceName: string,
  kind: OrderImportKind,
  example: boolean,
): Promise<ShipmentPlanExisting> {
  const orders = await client.query<{
    source_key: string;
    order_id: string;
    order_no: string;
    status: string;
    payment_mode: string;
    courier_returned: boolean;
    cod_amount: string;
    order_date: string;
  }>(
    `SELECT l.source_key,
            o.id::text AS order_id,
            o.order_no,
            o.status::text AS status,
            o.payment_mode::text AS payment_mode,
            o.courier_returned_at IS NOT NULL AS courier_returned,
            o.cod_amount::text AS cod_amount,
            o.order_date::text AS order_date
     FROM import_row_links AS l
     JOIN orders AS o ON o.id = l.target_id
     WHERE l.target_table = 'orders' AND l.source_name = $1 AND o.deleted_at IS NULL`,
    [ordersSourceName],
  );
  const couriers = await client.query<{
    id: string;
    code: string;
    cn_pattern: string | null;
    account_id: string | null;
    cn_prefix: string | null;
  }>(
    `SELECT c.id::text AS id, c.code, c.cn_pattern, a.id::text AS account_id, a.cn_prefix
     FROM couriers AS c
     LEFT JOIN courier_accounts AS a
       ON canonical_courier_id(a.courier_id) = canonical_courier_id(c.id) AND a.is_active
     WHERE c.is_active
     ORDER BY c.code, a.account_no`,
  );
  const taken = await client.query<{ code: string; cn: string }>(
    `SELECT c.code, s.cn
     FROM shipments AS s
     JOIN couriers AS c ON c.id = s.courier_id
     WHERE s.cn IS NOT NULL`,
  );
  const busy = await client.query<{ order_id: string }>(
    `SELECT order_id::text AS order_id FROM shipment_orders WHERE is_active`,
  );
  const links = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT DISTINCT ON (source_key) source_key, content_sha256
     FROM import_row_links
     WHERE source_name = $1
       AND target_table IN ('shipments', 'import_review_items')
     ORDER BY source_key, (target_table = 'shipments') DESC, id`,
    [sourceName],
  );
  const storedRows = await client.query<{
    order_id: string;
    shipment_id: string;
    cn: string | null;
    courier_code: string | null;
    booking_source: string;
    locked: boolean;
    settled: boolean;
    tracking_owned: boolean;
  }>(
    `SELECT so.order_id::text AS order_id,
            s.id::text AS shipment_id,
            s.cn,
            c.code AS courier_code,
            s.booking_source::text AS booking_source,
            (
              s.booking_source IS DISTINCT FROM 'import'
              OR s.courier_booking_ref IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM shipment_tracking_events AS e
                WHERE e.shipment_id = s.id AND e.source = 'manual'
              )
            ) AS locked,
            EXISTS (
              SELECT 1 FROM settlement_lines AS l
              WHERE l.shipment_id = s.id AND NOT l.is_void
            ) AS settled,
            EXISTS (
              SELECT 1 FROM shipment_tracking_events AS e
              WHERE e.shipment_id = s.id AND e.source = 'api'
            ) AS tracking_owned
     FROM shipment_orders AS so
     JOIN shipments AS s ON s.id = so.shipment_id
     LEFT JOIN couriers AS c ON c.id = s.courier_id
     WHERE so.is_active`,
  );

  const ordersBySourceKey = new Map<string, LinkedOrder>();
  for (const row of orders.rows) {
    if (!isOrderStatus(row.status)) continue;
    if (row.payment_mode !== "cod" && row.payment_mode !== "bank_prepaid") continue;
    ordersBySourceKey.set(row.source_key, {
      orderId: row.order_id,
      orderNo: row.order_no,
      status: row.status,
      paymentMode: row.payment_mode,
      courierReturned: row.courier_returned,
      codAmount: row.cod_amount,
      orderDate: row.order_date,
    });
  }
  if (kind === "orders") {
    const shopifyOrders = await client.query<{
      order_id: string;
      order_no: string;
      status: string;
      payment_mode: string;
      courier_returned: boolean;
      cod_amount: string;
      order_date: string;
    }>(
      `SELECT o.id::text AS order_id,
              o.order_no,
              o.status::text AS status,
              o.payment_mode::text AS payment_mode,
              o.courier_returned_at IS NOT NULL AS courier_returned,
              o.cod_amount::text AS cod_amount,
              o.order_date::text AS order_date
       FROM orders AS o
       WHERE o.deleted_at IS NULL
         AND o.channel = 'shopify'`,
    );
    for (const row of shopifyOrders.rows) {
      const sourceKey = `sheet_orders:${row.order_no}`;
      if (ordersBySourceKey.has(sourceKey)) continue;
      if (!isOrderStatus(row.status)) continue;
      if (row.payment_mode !== "cod" && row.payment_mode !== "bank_prepaid") continue;
      ordersBySourceKey.set(sourceKey, {
        orderId: row.order_id,
        orderNo: row.order_no,
        status: row.status,
        paymentMode: row.payment_mode,
        courierReturned: row.courier_returned,
        codAmount: row.cod_amount,
        orderDate: row.order_date,
      });
    }
  }
  const couriersByCode = new Map<string, CourierRecord>();
  for (const row of couriers.rows) {
    const current = couriersByCode.get(row.code) ?? {
      id: row.id,
      code: row.code,
      pattern: row.cn_pattern,
      accounts: [],
    };
    if (row.account_id) current.accounts.push({ id: row.account_id, prefix: row.cn_prefix });
    couriersByCode.set(row.code, current);
  }
  const trax = couriersByCode.get("trax");
  if (trax) couriersByCode.set("sonic", trax);

  return {
    kind,
    example,
    links: new Map(links.rows.map((row) => [row.source_key, row.content_sha256])),
    ordersBySourceKey,
    couriersByCode,
    takenCn: new Set(taken.rows.map((row) => cnKey(canonicalCourierCode(row.code), row.cn))),
    ordersWithShipment: new Set(busy.rows.map((row) => row.order_id)),
    storedShipments: new Map(
      storedRows.rows.map((row) => [
        row.order_id,
        {
          shipmentId: row.shipment_id,
          orderId: row.order_id,
          cn: row.cn,
          courierCode: row.courier_code,
          bookingSource: row.booking_source,
          locked: row.locked,
          settled: row.settled,
          trackingOwned: row.tracking_owned,
        },
      ]),
    ),
  };
}

function isOrderStatus(value: string): value is SheetOrderStatus {
  return ORDER_STATUSES.has(value as SheetOrderStatus);
}

async function applyShipment(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedShipmentRow; example: boolean; startedBy: string | null },
): Promise<void> {
  const row = input.row;
  if (!row.orderId || !row.status || !input.startedBy) {
    throw new Error(`Row ${row.sheetRow} is missing a value the shipment needs.`);
  }
  const inserted = await client.query<{ id: string }>(
    `SELECT import_history_shipment(
       $1::bigint,
       $2::delivery_method,
       $3::bigint,
       $4::bigint,
       $5,
       $6,
       $7::shipment_status,
       $8::boolean,
       $9,
       $10::bigint,
       $11::timestamptz,
       $12
     )::text AS id`,
    [
      row.orderId,
      row.deliveryMethod,
      row.courierId,
      row.accountId,
      row.cnPending ? null : row.cn,
      row.courierStatusRaw,
      row.status,
      row.cnPending,
      row.handNote,
      input.startedBy,
      row.bookedAt,
      row.city === "" ? null : row.city,
    ],
  );
  const shipmentId = inserted.rows[0]?.id;
  if (!shipmentId) throw new Error(`Shipment for ${row.sourceKey} was not created.`);
  await insertLink(client, input, row.sourceKey, "shipments", shipmentId);
  const link = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM shipment_orders WHERE shipment_id = $1::bigint AND order_id = $2::bigint`,
    [shipmentId, row.orderId],
  );
  const linkId = link.rows[0]?.id;
  if (!linkId) throw new Error(`Shipment ${shipmentId} has no order link.`);
  await insertLink(client, input, `${row.sourceKey}:link`, "shipment_orders", linkId);
  for (const issueCode of row.issueCodes) {
    await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: row.sourceKey,
      issueCode,
      detail: ISSUE_DETAIL[issueCode] ?? row.detail,
      raw: reviewRaw(row),
    });
  }
}

async function applyShipmentCorrection(
  client: SqlClient,
  input: { row: PlannedShipmentRow; stored: StoredShipment; snapshot: Date },
): Promise<void> {
  const cn = input.row.cnNorm;
  if (cn && cn !== input.stored.cn) {
    await client.query(
      `UPDATE shipments
       SET cn = $2,
           cn_raw = $3,
           cn_pending = false,
           cn_added_at = coalesce(cn_added_at, $4::timestamptz),
           courier_id = coalesce($5::bigint, courier_id),
           courier_account_id = coalesce($6::bigint, courier_account_id),
           courier_status_raw = coalesce($7, courier_status_raw)
       WHERE id = $1::bigint`,
      [
        input.stored.shipmentId,
        cn,
        input.row.cn,
        input.snapshot.toISOString(),
        input.row.courierId,
        input.row.accountId,
        input.row.courierStatusRaw === "" ? null : input.row.courierStatusRaw,
      ],
    );
    return;
  }
  if (!input.stored.cn && cn) {
    await client.query(
      `UPDATE shipments
       SET cn = $2, cn_raw = $3, cn_pending = false, cn_added_at = $4::timestamptz
       WHERE id = $1::bigint`,
      [input.stored.shipmentId, cn, input.row.cn, input.snapshot.toISOString()],
    );
  }
}

async function applyReview(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedShipmentRow; example: boolean },
): Promise<void> {
  const row = input.row;
  if (row.outcome === "review" && row.flagReason) {
    const detail = ISSUE_DETAIL[row.flagReason] ?? row.detail ?? row.flagReason;
    await client.query(`SELECT flag_cn_for_review($1, $2, $3, $4, $5)`, [
      row.flagCourierCode,
      row.cn === "" ? null : row.cn,
      row.orderNo ?? row.sourceKey,
      row.flagReason,
      input.example ? `EXAMPLE: ${detail}` : detail,
    ]);
  }
  if (row.issueCodes.length === 0) return;
  const existing = await client.query(
    `SELECT 1 FROM import_row_links
     WHERE source_name = $1 AND source_key = $2 AND target_table IN ('shipments', 'import_review_items')`,
    [input.sourceName, row.sourceKey],
  );
  let linked = (existing.rowCount ?? 0) > 0;
  for (const code of row.issueCodes) {
    const reviewId = await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: row.sourceKey,
      issueCode: code,
      detail: row.detail ?? ISSUE_DETAIL[code] ?? null,
      raw: reviewRaw(row),
    });
    if (!linked) {
      await insertLink(client, input, row.sourceKey, "import_review_items", reviewId);
      linked = true;
    }
  }
}

async function insertReviewItem(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    sourceKey: string;
    issueCode: string;
    detail: string | null;
    raw: Record<string, unknown>;
  },
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_review_items (
       import_run_id, area, issue_code, source_name, source_key, raw_values, detail
     ) VALUES ($1, 'shipments', $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
       SET raw_values = EXCLUDED.raw_values,
           detail = EXCLUDED.detail,
           import_run_id = EXCLUDED.import_run_id,
           status = 'open',
           resolved_at = NULL,
           resolved_by = NULL,
           resolution_note = NULL
       WHERE import_review_items.status = 'open'
          OR import_review_items.raw_values->>'content_sha256' IS DISTINCT FROM EXCLUDED.raw_values->>'content_sha256'
     RETURNING id::text AS id`,
    [input.runId, input.issueCode, input.sourceName, input.sourceKey, JSON.stringify(input.raw), input.detail],
  );
  const id = inserted.rows[0]?.id;
  if (id) return id;
  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM import_review_items
     WHERE area = 'shipments' AND issue_code = $1 AND source_name = $2 AND source_key = $3`,
    [input.issueCode, input.sourceName, input.sourceKey],
  );
  const found = existing.rows[0]?.id;
  if (!found) throw new Error("The import review row was not created.");
  return found;
}

async function insertLink(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedShipmentRow },
  sourceKey: string,
  targetTable: string,
  targetId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_links (
       import_run_id, source_name, source_key, target_table, target_id, content_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.runId, input.sourceName, sourceKey, targetTable, targetId, input.row.contentSha256],
  );
}

function reviewRaw(row: PlannedShipmentRow): Record<string, unknown> {
  return {
    sheet_row: row.sheetRow,
    order_no: row.orderNo,
    courier: row.courier,
    cn: row.cn,
    cn_raw: row.cn,
    courier_status_raw: row.courierStatusRaw,
    content_sha256: row.contentSha256,
  };
}

async function finishRun(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    status: "finished" | "failed";
    report: ShipmentImportReport | null;
    errorSummary: string | null;
    rowsRead: number;
  },
): Promise<ShipmentImportResult> {
  const report = input.report;
  const rowsImported = (report?.outcomes.imported ?? 0) + (report?.outcomes.imported_with_flag ?? 0) + (report?.outcomes.applied ?? 0);
  const rowsUnchanged = report?.outcomes.unchanged ?? 0;
  const rowsChanged = report?.outcomes.changed ?? 0;
  const rowsToReview =
    (report?.outcomes.imported_with_flag ?? 0) +
    (report?.outcomes.changed ?? 0) +
    (report?.outcomes.review ?? 0) +
    (report?.outcomes.error ?? 0);
  const rowsError = report?.outcomes.error ?? 0;
  await client.query(
    `UPDATE import_runs
     SET status = $2,
         rows_read = $3,
         rows_imported = $4,
         rows_unchanged = $5,
         rows_changed = $6,
         rows_to_review = $7,
         rows_error = $8,
         dry_run_report = $9::jsonb,
         error_summary = $10,
         finished_at = now()
     WHERE id = $1`,
    [
      input.runId,
      input.status,
      input.rowsRead,
      rowsImported,
      rowsUnchanged,
      rowsChanged,
      rowsToReview,
      rowsError,
      report ? JSON.stringify(report) : null,
      input.errorSummary,
    ],
  );
  return {
    runId: input.runId,
    mode: input.mode,
    status: input.status,
    sourceName: input.sourceName,
    rowsRead: input.rowsRead,
    rowsImported,
    rowsUnchanged,
    rowsChanged,
    rowsToReview,
    rowsError,
    report,
    errorSummary: input.errorSummary,
  };
}

async function actorId(client: SqlClient): Promise<string | null> {
  const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [OWNER_ACTOR_EMAIL]);
  return rows.rows[0]?.id ?? null;
}

async function tableCount(client: SqlClient, table: "stock_movements" | "loadsheets" | "couriers" | "shopify_inventory_sync"): Promise<number> {
  const rows = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
  return rows.rows[0]?.count ?? 0;
}

async function insertFailedRun(
  client: SqlClient,
  input: { file: LoadedFile; sourceName: string; snapshot: Date; mode: ImportMode; error: unknown },
): Promise<ShipmentImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('shipments', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, errorText(input.error), startedBy],
  );
  return {
    runId: inserted.rows[0]?.id ?? "",
    mode: input.mode,
    status: "failed",
    sourceName: input.sourceName,
    rowsRead: 0,
    rowsImported: 0,
    rowsUnchanged: 0,
    rowsChanged: 0,
    rowsToReview: 0,
    rowsError: 1,
    report: null,
    errorSummary: errorText(input.error),
  };
}

class DryRunRollback extends Error {
  constructor() {
    super("dry-run rollback");
    this.name = "DryRunRollback";
  }
}

function markShipmentApplyFailed(row: PlannedShipmentRow, error: string): void {
  row.outcome = "error";
  row.issueCodes = [APPLY_FAILED];
  row.detail = applyFailedDetail(row.sheetRow, row.sourceKey, error);
}

export function shipmentImportUsage(): string {
  return [
    "Usage: pnpm import:shipments -- --file <path.csv|xlsx> [--kind orders|manual] [--apply] [--snapshot <YYYY-MM-DD>] [--source <name>] [--orders-source <name>] [--report-missing]",
    "Dry run is the default. It applies inside a transaction, writes the report, and rolls the writes back.",
    "Orders is the default kind. Run it again with --kind manual for the Manual Orders export.",
    "--apply writes shipments and shipment links for rows whose orders are already imported, including Shopify-synced orders matched by order number. Duplicate CNs, Other, and a missing CN go to review. History sets the shipment status directly and posts no stock.",
    "The file has to be a local export. This command does not connect to Google Sheets, Shopify, or a courier portal.",
    "Example: pnpm import:shipments -- --file examples/orders.example.csv",
  ].join("\n");
}

export type ShipmentCliArgs = {
  filePath: string;
  mode: ImportMode;
  sourceName?: string;
  ordersSourceName?: string;
  snapshotTakenAt?: Date;
  kind: OrderImportKind;
  sheetName?: string;
  reportMissing?: boolean;
};

export function parseShipmentImportArgs(argv: string[]): { ok: true; args: ShipmentCliArgs } | { ok: false; error: string } {
  let filePath = "";
  let mode: ImportMode = "dry_run";
  let sourceName: string | undefined;
  let ordersSourceName: string | undefined;
  let snapshot: string | undefined;
  let kind: OrderImportKind = "orders";
  let sheetName: string | undefined;
  let reportMissing = false;
  let apply = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--") continue;
    if (token === "--help" || token === "-h") return { ok: false, error: "" };
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
    const next = () => {
      if (inline !== undefined) return inline;
      i += 1;
      const value = argv[i];
      if (value === undefined || value.startsWith("--")) return null;
      return value;
    };
    if (token === "--file" || token.startsWith("--file=")) {
      const value = next();
      if (!value) return { ok: false, error: "--file needs a local path." };
      filePath = value;
      continue;
    }
    if (token === "--source" || token.startsWith("--source=")) {
      const value = next();
      if (!value) return { ok: false, error: "--source needs a name." };
      sourceName = value;
      continue;
    }
    if (token === "--orders-source" || token.startsWith("--orders-source=")) {
      const value = next();
      if (!value) return { ok: false, error: "--orders-source needs the orders import source name." };
      ordersSourceName = value;
      continue;
    }
    if (token === "--kind" || token.startsWith("--kind=")) {
      const value = next();
      if (value !== "orders" && value !== "manual") return { ok: false, error: "--kind is orders or manual." };
      kind = value;
      continue;
    }
    if (token === "--snapshot" || token.startsWith("--snapshot=")) {
      const value = next();
      if (!value) return { ok: false, error: "--snapshot needs a date or time." };
      snapshot = value;
      continue;
    }
    if (token === "--sheet" || token.startsWith("--sheet=")) {
      const value = next();
      if (!value) return { ok: false, error: "--sheet needs a tab name." };
      sheetName = value;
      continue;
    }
    if (token === "--report-missing") {
      reportMissing = true;
      continue;
    }
    if (token === "--apply") {
      apply = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    return { ok: false, error: `Unknown argument ${token}.` };
  }

  if (apply && dryRun) return { ok: false, error: "Pass either --apply or --dry-run." };
  if (!filePath) return { ok: false, error: "--file is required. Dry run is the default." };
  if (apply) mode = "apply";

  let snapshotTakenAt: Date | undefined;
  if (snapshot) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(snapshot) ? new Date(`${snapshot}T00:00:00+05:00`) : new Date(snapshot);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "--snapshot needs a date (YYYY-MM-DD) or an ISO time." };
    snapshotTakenAt = parsed;
  }
  return { ok: true, args: { filePath, mode, sourceName, ordersSourceName, snapshotTakenAt, kind, sheetName, reportMissing } };
}

export function shipmentsExampleFilePath(): string {
  return path.join(process.cwd(), "examples", "orders.example.csv");
}

export { ImportFileError };
