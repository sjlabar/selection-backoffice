import path from "node:path";
import { OWNER_ACTOR_EMAIL } from "@/lib/actors";
import { canonicalCourierCode, cnLooksIncomplete, mapCourierText, normalizeReturnCn } from "@/lib/courier-sheet";
import { headerKey } from "@/lib/import-skus";
import {
  RETURN_STOCK_NOTE,
  emptyReturnChecks,
  outcomeLanded,
  type ImportMode,
  type ReturnImportChecks,
  type ReturnImportReport,
  type ReturnReviewRow,
  type RowOutcome,
} from "@/lib/import-report";
import {
  IMPORT_LOCK_KEY,
  contentSha256,
  errorText,
  resolveExampleFlag,
  resolveSourceName,
  type SqlClient,
} from "@/lib/import-run";
import { parseSheetDate } from "@/lib/sheet-status";
import {
  APPLY_FAILED,
  applyFailedDetail,
  tryImportSavepoint,
  withImportSavepoint,
} from "@/lib/import-apply";
import { ImportFileError, readLocalExport, type SheetRow } from "@/lib/spreadsheet";

const BATCH_NOTE = "History import of a returns scan export";

const ISSUE_DETAIL: Record<string, string> = {
  return_not_found: "This CN matches no shipment. The scan is logged and the not-found queue is open. No receipt was created.",
  incomplete_scan:
    "This CN is too short to be a tracking number. The scan is logged as invalid and the not-found queue records it as an incomplete scan.",
  duplicate_scan: "This CN already has a live receipt. The scan is logged as a duplicate. No second receipt and no stock.",
  return_condition_missing:
    "The sheet has no sellable or damaged count. The receipt is saved with the condition waiting, and no stock is posted.",
  delivered_conflict: "The parcel was scanned while the order is Delivered. The receipt is saved and the order status stays Delivered.",
  courier_unmapped: "The courier text is not in the courier list. The scan still uses the shipment when the CN matches one parcel.",
  cn_on_two_couriers: "This CN is on more than one courier and the sheet does not say which. The row was not imported.",
  order_cn_mismatch: "The order number on the scan is not one of the orders on this CN. The receipt follows the CN.",
  batch_missing: "Batch ID is blank. This row was not imported.",
  cn_missing: "CN and Raw Scan are blank. This row was not imported.",
  date_invalid: "Date/Time is not a date. This row was not imported.",
  changed_since_last_import:
    "This source key was imported before with different cell values. The stored scan and receipt were left as they are.",
  repeat_unmatched_scan: "This unmatched CN is already on the open not-found queue. The scan is logged and no second queue row is opened.",
  courier_mismatch:
    "The courier on the scan is not the courier on the only shipment with this CN. The receipt follows the CN.",
};

const HEADER_ALIASES = {
  scannedAt: ["date/time", "date time", "datetime", "scanned at", "date"],
  batchNo: ["batch id", "batch", "batch no", "batch number"],
  cn: ["cn", "cn/tracking #", "cn/tracking", "tracking #", "tracking"],
  courier: ["courier"],
  orderNo: ["order #", "order no", "order number"],
  sku: ["sku", "sku code"],
  sheetStatus: ["sheet status", "status"],
  notes: ["notes", "note"],
  rawScan: ["raw scan", "raw"],
} as const;

type HeaderField = keyof typeof HEADER_ALIASES;

export type ReturnHeaders = { ok: true; columns: Partial<Record<HeaderField, string>> } | { ok: false; error: string };

export type ReturnSheetRow = {
  sheetRow: number;
  cells: Record<string, string>;
  scannedAtRaw: string;
  batchNo: string;
  cn: string;
  courier: string;
  orderNo: string;
  sku: string;
  sheetStatus: string;
  notes: string;
  rawScan: string;
};

export type ReturnMatch = {
  id: string;
  cn: string;
  courierId: string | null;
  courierCode: string | null;
  hasReceipt: boolean;
  orderNos: string[];
  delivered: boolean;
  dispatched: boolean;
};

export type ReturnPlanExisting = {
  links: ReadonlyMap<string, string>;
  byCn: ReadonlyMap<string, ReturnMatch[]>;
  couriersByCode: ReadonlyMap<string, string>;
  openQueue: ReadonlySet<string>;
};

type QueueReason = "no_shipment_for_cn" | "incomplete_scan";
type ScanResult = "matched" | "duplicate" | "not_found" | "invalid_format";

export type PlannedReturnRow = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: RowOutcome;
  issueCodes: string[];
  detail: string | null;
  batchNo: string;
  rawScan: string;
  cnNorm: string | null;
  courier: string;
  courierId: string | null;
  orderNo: string | null;
  shipmentId: string | null;
  result: ScanResult | null;
  queueReason: QueueReason | null;
  scannedAt: string | null;
  createsReceipt: boolean;
  opensQueue: boolean;
  marksReturned: boolean;
};

export type ReturnImportResult = {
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
  report: ReturnImportReport | null;
  errorSummary: string | null;
};

export type RunReturnImportOptions = {
  filePath: string;
  mode?: ImportMode;
  sourceName?: string;
  snapshotTakenAt?: Date;
  example?: boolean;
  sheetName?: string;
  manageTransaction?: boolean;
};

export function defaultReturnSourceName(): string {
  return "master sheet / Returns Scan";
}

export function mapReturnHeaders(headers: string[]): ReturnHeaders {
  const columns: Partial<Record<HeaderField, string>> = {};
  for (const header of headers) {
    const key = headerKey(header);
    if (key === "") continue;
    let matched = false;
    for (const field of Object.keys(HEADER_ALIASES) as HeaderField[]) {
      const aliases: readonly string[] = HEADER_ALIASES[field];
      if (!aliases.includes(key)) continue;
      if (matched || columns[field]) return { ok: false, error: `The file has two ${header} columns.` };
      columns[field] = header;
      matched = true;
    }
  }
  if (!columns.batchNo) return { ok: false, error: "The file needs a Batch ID column." };
  if (!columns.cn && !columns.rawScan) return { ok: false, error: "The file needs a CN column or a Raw Scan column." };
  return { ok: true, columns };
}

function cell(row: SheetRow, header: string | undefined): string {
  if (!header) return "";
  return row.cells[header] ?? "";
}

export function returnRowsFromSheet(rows: SheetRow[], headers: ReturnHeaders & { ok: true }): ReturnSheetRow[] {
  const columns = headers.columns;
  return rows.map((row) => ({
    sheetRow: row.sheetRow,
    cells: row.cells,
    scannedAtRaw: cell(row, columns.scannedAt),
    batchNo: cell(row, columns.batchNo).trim(),
    cn: cell(row, columns.cn).trim(),
    courier: cell(row, columns.courier).trim(),
    orderNo: cell(row, columns.orderNo).trim(),
    sku: cell(row, columns.sku).trim(),
    sheetStatus: cell(row, columns.sheetStatus).trim(),
    notes: cell(row, columns.notes).trim(),
    rawScan: cell(row, columns.rawScan).trim(),
  }));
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

export function parseScanTimestamp(raw: string): string | null {
  const text = raw.trim();
  if (text === "") return null;
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)$/.exec(text);
  const parts = iso ? [iso[1] ?? "", iso[2] ?? ""] : text.split(/\s+/);
  const date = parseSheetDate(parts[0] ?? "");
  if (!date) return null;
  const time = parts[1];
  if (!time) return `${date}T00:00:00+05:00`;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? "0");
  if (hour > 23 || minute > 59 || second > 59) return null;
  return `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}+05:00`;
}

export function planReturnSheet(rows: ReturnSheetRow[], existing: ReturnPlanExisting, snapshotIso: string): PlannedReturnRow[] {
  const queued = new Set(existing.openQueue);
  const claimedReceipts = new Set<string>();
  const planned: PlannedReturnRow[] = [];

  for (const row of rows) {
    const sourceKey = `sheet_returns:r${row.sheetRow}`;
    const plannedRow = blankPlan(row, sourceKey);
    const previous = existing.links.get(sourceKey);
    if (previous !== undefined) {
      plannedRow.outcome = previous === plannedRow.contentSha256 ? "unchanged" : "changed";
      plannedRow.issueCodes = plannedRow.outcome === "changed" ? ["changed_since_last_import"] : [];
      plannedRow.detail = detailFor(plannedRow.issueCodes);
      planned.push(plannedRow);
      continue;
    }
    decide(plannedRow, row, existing, queued, claimedReceipts, snapshotIso);
    planned.push(plannedRow);
  }
  return planned;
}

function blankPlan(row: ReturnSheetRow, sourceKey: string): PlannedReturnRow {
  return {
    sheetRow: row.sheetRow,
    sourceKey,
    contentSha256: contentSha256(canonicalCells(row.cells)),
    outcome: "review",
    issueCodes: [],
    detail: null,
    batchNo: row.batchNo,
    rawScan: row.rawScan !== "" ? row.rawScan : row.cn,
    cnNorm: null,
    courier: row.courier,
    courierId: null,
    orderNo: row.orderNo === "" ? null : row.orderNo,
    shipmentId: null,
    result: null,
    queueReason: null,
    scannedAt: null,
    createsReceipt: false,
    opensQueue: false,
    marksReturned: false,
  };
}

function decide(
  plannedRow: PlannedReturnRow,
  row: ReturnSheetRow,
  existing: ReturnPlanExisting,
  queued: Set<string>,
  claimedReceipts: Set<string>,
  snapshotIso: string,
): void {
  if (row.batchNo === "") {
    plannedRow.issueCodes = ["batch_missing"];
    finishReview(plannedRow);
    return;
  }
  if (plannedRow.rawScan === "") {
    plannedRow.issueCodes = ["cn_missing"];
    finishReview(plannedRow);
    return;
  }
  if (row.scannedAtRaw.trim() !== "") {
    const parsed = parseScanTimestamp(row.scannedAtRaw);
    if (!parsed) {
      plannedRow.issueCodes = ["date_invalid"];
      finishReview(plannedRow);
      return;
    }
    plannedRow.scannedAt = parsed;
  } else {
    plannedRow.scannedAt = snapshotIso;
  }

  const cnNorm = normalizeReturnCn(plannedRow.rawScan);
  plannedRow.cnNorm = cnNorm;
  if (!cnNorm) {
    plannedRow.issueCodes = ["cn_missing"];
    finishReview(plannedRow);
    return;
  }

  const mapped = mapCourierText(row.courier);
  const known = mapped.kind === "courier" ? existing.couriersByCode.get(mapped.code) : undefined;
  if (mapped.kind === "courier" && known) plannedRow.courierId = known;
  const flags: string[] = [];
  if ((mapped.kind === "other" || mapped.kind === "unknown" || (mapped.kind === "courier" && !known)) && row.courier !== "") {
    flags.push("courier_unmapped");
  }

  let matches = existing.byCn.get(cnNorm) ?? [];
  if (known && mapped.kind === "courier") {
    const narrowed = matches.filter(
      (match) => canonicalCourierCode(match.courierCode ?? "") === mapped.code,
    );
    if (narrowed.length > 0) matches = narrowed;
    else if (matches.length > 0) flags.push("courier_mismatch");
  }

  if (matches.length > 1) {
    plannedRow.issueCodes = ["cn_on_two_couriers"];
    finishReview(plannedRow);
    return;
  }

  if (matches.length === 1) {
    const match = matches[0];
    if (!match) return;
    plannedRow.shipmentId = match.id;
    plannedRow.courierId = match.courierId ?? plannedRow.courierId;
    if (row.orderNo !== "" && !match.orderNos.includes(row.orderNo)) flags.push("order_cn_mismatch");
    if (match.hasReceipt || claimedReceipts.has(match.id)) {
      plannedRow.result = "duplicate";
      plannedRow.issueCodes = [...flags, "duplicate_scan"];
      plannedRow.outcome = "imported_with_flag";
      plannedRow.detail = detailFor(plannedRow.issueCodes);
      return;
    }
    claimedReceipts.add(match.id);
    plannedRow.result = "matched";
    plannedRow.createsReceipt = true;
    flags.push("return_condition_missing");
    if (match.delivered) flags.push("delivered_conflict");
    plannedRow.marksReturned = match.dispatched && !match.delivered;
    plannedRow.issueCodes = flags;
    plannedRow.outcome = "imported_with_flag";
    plannedRow.detail = detailFor(flags);
    return;
  }

  const incomplete = cnLooksIncomplete(cnNorm);
  plannedRow.result = incomplete ? "invalid_format" : "not_found";
  const issue = incomplete ? "incomplete_scan" : "return_not_found";
  if (queued.has(cnNorm)) {
    plannedRow.issueCodes = [...flags, "repeat_unmatched_scan"];
    plannedRow.queueReason = null;
    plannedRow.opensQueue = false;
  } else {
    queued.add(cnNorm);
    plannedRow.queueReason = incomplete ? "incomplete_scan" : "no_shipment_for_cn";
    plannedRow.opensQueue = true;
    plannedRow.issueCodes = [...flags, issue];
  }
  plannedRow.outcome = "imported_with_flag";
  plannedRow.detail = detailFor(plannedRow.issueCodes);
}

function finishReview(plannedRow: PlannedReturnRow): void {
  plannedRow.outcome = "review";
  plannedRow.detail = detailFor(plannedRow.issueCodes);
}

export function buildReturnReport(rows: PlannedReturnRow[]): ReturnImportReport {
  const outcomes = { imported: 0, imported_with_flag: 0, unchanged: 0, changed: 0, applied: 0, review: 0, error: 0 };
  const checks = emptyReturnChecks();
  const reviewRows: ReturnReviewRow[] = [];
  let receipts = 0;
  let queue = 0;
  let marked = 0;
  let expectedScans = 0;
  let expectedReceipts = 0;
  let notFound = 0;
  let expectedNotFound = 0;
  const scanGap: string[] = [];
  const receiptGap: string[] = [];
  const notFoundGap: string[] = [];

  for (const row of rows) {
    outcomes[row.outcome] += 1;
    for (const code of row.issueCodes) {
      if (code in checks) checks[code as keyof ReturnImportChecks] += 1;
    }
    const landed = outcomeLanded(row.outcome);
    if (landed) expectedScans += 1;
    else scanGap.push(row.sourceKey);
    if (row.createsReceipt) {
      receipts += 1;
      if (landed) expectedReceipts += 1;
      else receiptGap.push(row.sourceKey);
    }
    if (row.opensQueue && row.queueReason === "no_shipment_for_cn") {
      notFound += 1;
      if (landed) expectedNotFound += 1;
      else notFoundGap.push(row.sourceKey);
    }
    if (row.opensQueue) queue += 1;
    if (row.marksReturned) marked += 1;
    if (row.outcome === "imported_with_flag" || row.outcome === "changed" || row.outcome === "review" || row.outcome === "error") {
      reviewRows.push({
        sheetRow: row.sheetRow,
        sourceKey: row.sourceKey,
        outcome: row.outcome,
        orderNo: row.orderNo,
        issueCodes: row.issueCodes,
        detail: row.detail,
        batchNo: row.batchNo,
        courier: row.courier,
        cn: row.rawScan,
      });
    }
  }

  return {
    area: "returns",
    stockNote: RETURN_STOCK_NOTE,
    outcomes,
    totals: {
      scans_read: rows.length,
      receipts_would_import: receipts,
      queue_would_open: queue,
      orders_would_mark_returned: marked,
    },
    checks,
    reviewRows,
    source_summary: {
      rows_read: rows.length,
      scans: rows.length,
      expected_scans: expectedScans,
      receipts,
      expected_receipts: expectedReceipts,
      not_found: notFound,
      expected_not_found: expectedNotFound,
      orders_marked_returned: marked,
      scan_gap_keys: scanGap,
      receipt_gap_keys: receiptGap,
      not_found_gap_keys: notFoundGap,
    },
  };
}

export async function runReturnImport(client: SqlClient, options: RunReturnImportOptions): Promise<ReturnImportResult> {
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const sourceName = resolveSourceName(options.sourceName?.trim() || defaultReturnSourceName(), example);
  const snapshot = options.snapshotTakenAt ?? new Date();
  const mode = options.mode ?? "dry_run";
  const own = options.manageTransaction !== false;

  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, { file, example, sourceName, snapshot, mode });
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
  input: { file: LoadedFile; example: boolean; sourceName: string; snapshot: Date; mode: ImportMode },
): Promise<ReturnImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('returns', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, startedBy],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const headers = mapReturnHeaders(input.file.headers);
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
  const syncBefore = await tableCount(client, "shopify_inventory_sync");
  const sheetRows = returnRowsFromSheet(input.file.rows, headers);
  const existing = await loadExisting(client, input.sourceName);
  const planned = planReturnSheet(sheetRows, existing, input.snapshot.toISOString());

  await withImportSavepoint(client, "return_import_writes", async () => {
    const batches = new Set<string>();
    for (const row of planned) {
      if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
        const applied = await tryImportSavepoint(client, "return_import_row", async () => {
          await applyReturn(client, { runId, sourceName: input.sourceName, row, example: input.example, startedBy });
        });
        if (!applied.ok) markReturnApplyFailed(row, applied.error);
        else if (row.batchNo) batches.add(row.batchNo);
      } else if (row.outcome === "review" || row.outcome === "changed") {
        await applyReview(client, { runId, sourceName: input.sourceName, row });
      }
    }
    if (startedBy && batches.size > 0) {
      await client.query(
        `UPDATE return_batches
         SET status = 'closed',
             closed_at = coalesce(closed_at, opened_at),
             closed_by = coalesce(closed_by, $2::bigint)
         WHERE status = 'open'
           AND batch_no = ANY($1::text[])
           AND notes LIKE '%History import%'`,
        [[...batches], startedBy],
      );
    }
    await client.query("SET CONSTRAINTS orders_status_matches_history IMMEDIATE");
    await client.query("SET CONSTRAINTS orders_status_matches_history DEFERRED");
    const stockAfter = await tableCount(client, "stock_movements");
    const syncAfter = await tableCount(client, "shopify_inventory_sync");
    if (stockAfter !== stockBefore) {
      throw new Error("Returns import posted a stock movement. History imports do not move stock.");
    }
    if (syncAfter !== syncBefore) {
      throw new Error("Returns import queued a Shopify stock push. The push stays off.");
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
        await applyReview(client, { runId, sourceName: input.sourceName, row });
      }
    }
  }

  const report = buildReturnReport(planned);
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

async function loadExisting(client: SqlClient, sourceName: string): Promise<ReturnPlanExisting> {
  const shipments = await client.query<{
    id: string;
    cn: string;
    courier_id: string | null;
    code: string | null;
    has_receipt: boolean;
  }>(
    `SELECT s.id::text AS id,
            s.cn,
            s.courier_id::text AS courier_id,
            c.code,
            EXISTS (
              SELECT 1 FROM return_receipts AS r
              WHERE r.shipment_id = s.id AND r.status = 'received'
            ) AS has_receipt
     FROM shipments AS s
     LEFT JOIN couriers AS c ON c.id = s.courier_id
     WHERE s.cn IS NOT NULL`,
  );
  const orders = await client.query<{ shipment_id: string; order_no: string; status: string }>(
    `SELECT so.shipment_id::text AS shipment_id, o.order_no, o.status::text AS status
     FROM shipment_orders AS so
     JOIN orders AS o ON o.id = so.order_id
     WHERE so.is_active AND o.deleted_at IS NULL`,
  );
  const couriers = await client.query<{ id: string; code: string }>(
    `SELECT id::text AS id, code FROM couriers WHERE is_active`,
  );
  const queue = await client.query<{ cn_norm: string }>(
    `SELECT cn_norm FROM return_not_found_queue WHERE status = 'open'`,
  );
  const links = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT DISTINCT ON (source_key) source_key, content_sha256
     FROM import_row_links
     WHERE source_name = $1
       AND target_table IN ('return_scans', 'import_review_items')
     ORDER BY source_key, (target_table = 'return_scans') DESC, id`,
    [sourceName],
  );

  const ordersByShipment = new Map<string, { orderNos: string[]; delivered: boolean; dispatched: boolean }>();
  for (const row of orders.rows) {
    const current = ordersByShipment.get(row.shipment_id) ?? { orderNos: [], delivered: false, dispatched: false };
    current.orderNos.push(row.order_no);
    if (row.status === "delivered") current.delivered = true;
    if (row.status === "dispatched") current.dispatched = true;
    ordersByShipment.set(row.shipment_id, current);
  }
  const byCn = new Map<string, ReturnMatch[]>();
  for (const row of shipments.rows) {
    const extra = ordersByShipment.get(row.id);
    const match: ReturnMatch = {
      id: row.id,
      cn: row.cn,
      courierId: row.courier_id,
      courierCode: row.code,
      hasReceipt: row.has_receipt,
      orderNos: extra?.orderNos ?? [],
      delivered: extra?.delivered ?? false,
      dispatched: extra?.dispatched ?? false,
    };
    const list = byCn.get(row.cn) ?? [];
    list.push(match);
    byCn.set(row.cn, list);
  }

  return {
    links: new Map(links.rows.map((row) => [row.source_key, row.content_sha256])),
    byCn,
    couriersByCode: (() => {
      const map = new Map(couriers.rows.map((row) => [row.code, row.id]));
      const traxId = map.get("trax");
      if (traxId) map.set("sonic", traxId);
      return map;
    })(),
    openQueue: new Set(queue.rows.map((row) => row.cn_norm)),
  };
}

async function applyReturn(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedReturnRow; example: boolean; startedBy: string | null },
): Promise<void> {
  const row = input.row;
  if (!row.result || !row.rawScan || !row.batchNo || !input.startedBy) {
    throw new Error(`Row ${row.sheetRow} is missing a value the return scan needs.`);
  }
  const note = input.example
    ? `EXAMPLE: ${BATCH_NOTE}. Condition was not on the sheet. No stock posted.`
    : `${BATCH_NOTE}. Condition was not on the sheet. No stock posted.`;
  const saved = await client.query<{ scan_id: string; receipt_id: string | null; queue_id: string | null }>(
    `SELECT scan_id::text AS scan_id, receipt_id::text AS receipt_id, queue_id::text AS queue_id
     FROM import_history_return(
       $1, $2, $3::bigint, $4::bigint, $5::return_scan_result, $6::return_not_found_reason,
       $7::bigint, $8::timestamptz, $9, $10
     )`,
    [
      row.batchNo,
      row.rawScan,
      row.courierId,
      row.shipmentId,
      row.result,
      row.queueReason,
      input.startedBy,
      row.scannedAt,
      input.example ? `EXAMPLE: ${BATCH_NOTE}` : BATCH_NOTE,
      note,
    ],
  );
  const scanId = saved.rows[0]?.scan_id;
  if (!scanId) throw new Error(`Return scan ${row.sourceKey} was not created.`);
  await insertLink(client, input, row.sourceKey, "return_scans", scanId);
  const receiptId = saved.rows[0]?.receipt_id;
  if (receiptId) await insertLink(client, input, row.sourceKey, "return_receipts", receiptId);
  const queueId = saved.rows[0]?.queue_id;
  if (queueId) await insertLink(client, input, row.sourceKey, "return_not_found_queue", queueId);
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

async function applyReview(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedReturnRow },
): Promise<void> {
  if (input.row.issueCodes.length === 0) return;
  const existing = await client.query(
    `SELECT 1 FROM import_row_links
     WHERE source_name = $1 AND source_key = $2 AND target_table IN ('return_scans', 'import_review_items')`,
    [input.sourceName, input.row.sourceKey],
  );
  let linked = (existing.rowCount ?? 0) > 0;
  for (const code of input.row.issueCodes) {
    const reviewId = await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: input.row.sourceKey,
      issueCode: code,
      detail: ISSUE_DETAIL[code] ?? input.row.detail,
      raw: reviewRaw(input.row),
    });
    if (!linked) {
      await insertLink(client, input, input.row.sourceKey, "import_review_items", reviewId);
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
     ) VALUES ($1, 'returns', $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
       SET raw_values = EXCLUDED.raw_values,
           detail = EXCLUDED.detail,
           import_run_id = EXCLUDED.import_run_id
       WHERE import_review_items.status = 'open'
     RETURNING id::text AS id`,
    [input.runId, input.issueCode, input.sourceName, input.sourceKey, JSON.stringify(input.raw), input.detail],
  );
  const id = inserted.rows[0]?.id;
  if (id) return id;
  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM import_review_items
     WHERE area = 'returns' AND issue_code = $1 AND source_name = $2 AND source_key = $3`,
    [input.issueCode, input.sourceName, input.sourceKey],
  );
  const found = existing.rows[0]?.id;
  if (!found) throw new Error("The import review row was not created.");
  return found;
}

async function insertLink(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedReturnRow },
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

function reviewRaw(row: PlannedReturnRow): Record<string, unknown> {
  return {
    sheet_row: row.sheetRow,
    batch_no: row.batchNo,
    order_no: row.orderNo,
    courier: row.courier,
    cn: row.cnNorm,
    raw_scan: row.rawScan,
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
    report: ReturnImportReport | null;
    errorSummary: string | null;
    rowsRead: number;
  },
): Promise<ReturnImportResult> {
  const report = input.report;
  const rowsImported = (report?.outcomes.imported ?? 0) + (report?.outcomes.imported_with_flag ?? 0);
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

async function tableCount(client: SqlClient, table: "stock_movements" | "shopify_inventory_sync"): Promise<number> {
  const rows = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
  return rows.rows[0]?.count ?? 0;
}

async function insertFailedRun(
  client: SqlClient,
  input: { file: LoadedFile; sourceName: string; snapshot: Date; mode: ImportMode; error: unknown },
): Promise<ReturnImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('returns', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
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

function markReturnApplyFailed(row: PlannedReturnRow, error: string): void {
  row.outcome = "error";
  row.issueCodes = [APPLY_FAILED];
  row.detail = applyFailedDetail(row.sheetRow, row.sourceKey, error);
}

export function returnImportUsage(): string {
  return [
    "Usage: pnpm import:returns -- --file <path.csv|xlsx> [--apply] [--snapshot <YYYY-MM-DD>] [--source <name>]",
    "Dry run is the default. It applies inside a transaction, writes the report, and rolls the writes back.",
    "--apply writes return batches, scans, and receipts for CNs that match a shipment. Unmatched scans open the not-found queue. Condition is not on the sheet, so no stock is posted. Courier-returned parcels that are not in this file do not get a receipt.",
    "The file has to be a local export. This command does not connect to Google Sheets, Shopify, or a courier portal.",
    "Example: pnpm import:returns -- --file examples/returns-scan.example.csv",
  ].join("\n");
}

export function returnsExampleFilePath(): string {
  return path.join(process.cwd(), "examples", "returns-scan.example.csv");
}

export { ImportFileError };
