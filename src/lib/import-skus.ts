import path from "node:path";
import { OWNER_ACTOR_EMAIL } from "@/lib/actors";
import {
  QUANTITY_NOTE,
  emptyChecks,
  type ImportMode,
  type ImportReviewRow,
  type RowOutcome,
  type SkuImportReport,
} from "@/lib/import-report";
import {
  contentSha256,
  errorText,
  resolveExampleFlag,
  resolveSourceName,
  type SqlClient,
  IMPORT_LOCK_KEY,
} from "@/lib/import-run";
import { closeAutoResolvedReviews, updateLinkHashes } from "@/lib/import-reapply";
import { normalizeSkuText, parseSkuCode, type ParsedSku } from "@/lib/sku";
import { ImportFileError, readLocalExport, type SheetRow } from "@/lib/spreadsheet";

const EXAMPLE_NOTE = "EXAMPLE: not real Selection.pk data";

const SKU_HEADERS = new Set(["sku", "sku code", "code"]);
const QTY_HEADERS = new Set(["quantity", "qty"]);
const COST_HEADERS = new Set(["cost price", "cost", "unit cost", "cost/pc"]);

const ISSUE_DETAIL: Record<string, string> = {
  mixed_colour_numbering:
    "This product has a single-colour SKU and numbered colour SKUs. Both rows are imported. A person decides which one stays.",
  cost_missing: "Cost Price is blank. The SKU is imported and no cost row is written.",
  cost_invalid:
    "Cost Price is not a PKR amount of zero or more, with at most two decimal places. The SKU is imported and no cost row is written.",
  duplicate_sku_in_file: "This SKU code is already on an earlier row of this file. This row is not imported.",
  changed_since_last_import:
    "This source key was imported before with different cell values. The stored SKU, product, and cost were left as they are.",
  sku_already_exists:
    "This SKU code is already in the database and has no import link for this source. It was left as it is.",
  blank_or_missing: "The SKU cell is blank or says SKU missing. Nothing was created. The text is on the SKU review queue.",
  bad_format: "The SKU text does not match the code format. Nothing was created. The text is on the SKU review queue.",
};

export type SkuSheetRow = {
  sheetRow: number;
  sku: string;
  quantity: string;
  cost: string;
  cells: Record<string, string>;
};

export type ColourShape = { plain: boolean; numbered: boolean };

export type PlannedSkuRow = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: RowOutcome;
  issueCodes: string[];
  detail: string | null;
  parsed: ParsedSku | null;
  costAmount: string | null;
  queueReason: "blank_or_missing" | "bad_format" | null;
  queueText: string | null;
  sku: string;
  quantity: string;
  cost: string;
};

export type SkuImportResult = {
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
  report: SkuImportReport | null;
  errorSummary: string | null;
};

export type RunSkuImportOptions = {
  filePath: string;
  mode?: ImportMode;
  sourceName?: string;
  snapshotTakenAt?: Date;
  example?: boolean;
  sheetName?: string;
  /** CLI commits. Tests pass false and roll the surrounding transaction back. */
  manageTransaction?: boolean;
};

type HeaderMap =
  | { ok: true; sku: string; quantity: string; cost: string }
  | { ok: false; error: string };

export function mapSkuHeaders(headers: string[]): HeaderMap {
  let sku: string | null = null;
  let quantity: string | null = null;
  let cost: string | null = null;
  for (const header of headers) {
    const key = headerKey(header);
    if (SKU_HEADERS.has(key)) {
      if (sku) return { ok: false, error: "The file has two SKU columns." };
      sku = header;
    } else if (QTY_HEADERS.has(key)) {
      if (quantity) return { ok: false, error: "The file has two Quantity columns." };
      quantity = header;
    } else if (COST_HEADERS.has(key)) {
      if (cost) return { ok: false, error: "The file has two Cost Price columns." };
      cost = header;
    }
  }
  if (!sku) return { ok: false, error: "The file needs a SKU column." };
  if (!quantity) {
    return {
      ok: false,
      error: "The file needs a Quantity column. Quantity is not posted as stock; the opening-stock import reads it later.",
    };
  }
  if (!cost) return { ok: false, error: "The file needs a Cost Price column." };
  return { ok: true, sku, quantity, cost };
}

export function headerKey(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, " ");
}

export function parseMoney(raw: string): { ok: true; amount: string } | { ok: false; blank: boolean } {
  const trimmed = raw.trim().replace(/,/g, "").replace(/^rs\.?\s*/i, "");
  if (trimmed === "") return { ok: false, blank: true };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { ok: false, blank: false };
  const [whole, frac = ""] = trimmed.split(".");
  if (whole === undefined || whole.length > 10 || !Number.isSafeInteger(Number(whole))) {
    return { ok: false, blank: false };
  }
  return { ok: true, amount: `${String(Number(whole))}.${frac.padEnd(2, "0")}` };
}

function parseQuantity(raw: string): "blank" | "negative" | "not_numeric" | { pieces: string } {
  const money = parseMoney(raw.replace(/^-/, ""));
  if (!money.ok && money.blank) return raw.trim().startsWith("-") ? "negative" : "blank";
  if (!money.ok) return "not_numeric";
  if (raw.trim().startsWith("-")) return "negative";
  return { pieces: money.amount };
}

function signedQuantityPaisa(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const negative = trimmed.startsWith("-");
  const money = parseMoney(negative ? trimmed.slice(1) : trimmed);
  if (!money.ok) return null;
  const paisa = toPaisa(money.amount);
  return negative ? -paisa : paisa;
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

function blankOrMissing(raw: string): boolean {
  const norm = normalizeSkuText(raw);
  return norm === "" || norm.includes("SKU MISSING");
}

function detailFor(codes: string[]): string | null {
  const lines = codes.map((code) => ISSUE_DETAIL[code]).filter((line): line is string => line !== undefined);
  return lines.length > 0 ? lines.join(" ") : null;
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

export function planSkuSheet(
  rows: SkuSheetRow[],
  existing: {
    skuCodes: ReadonlySet<string>;
    colourShapes: ReadonlyMap<string, ColourShape>;
    links: ReadonlyMap<string, string>;
    costs?: ReadonlyMap<string, string | null>;
    example: boolean;
  },
): PlannedSkuRow[] {
  const keyCount = new Map<string, number>();
  const nextKey = (base: string): string => {
    const seen = (keyCount.get(base) ?? 0) + 1;
    keyCount.set(base, seen);
    return seen === 1 ? base : `${base}#${seen}`;
  };

  const planned: PlannedSkuRow[] = rows.map((row) => {
    const hash = contentSha256(canonicalCells(row.cells));
    const parsedRaw = parseSkuCode(row.sku);
    // Colour 0 is not a colour. The database rejects it, so the row goes to review
    // instead of failing the whole file.
    const parsed = parsedRaw && parsedRaw.colourNo === 0 ? null : parsedRaw;
    const money = parseMoney(row.cost);
    const base: PlannedSkuRow = {
      sheetRow: row.sheetRow,
      sourceKey: "",
      contentSha256: hash,
      outcome: "review",
      issueCodes: [],
      detail: null,
      parsed,
      costAmount: null,
      queueReason: null,
      queueText: null,
      sku: row.sku,
      quantity: row.quantity,
      cost: row.cost,
    };

    if (!parsed) {
      const reason = blankOrMissing(row.sku) ? "blank_or_missing" : "bad_format";
      const queueText = queueLabel(row.sku, existing.example);
      base.sourceKey = nextKey(`text:${normalizeSkuText(queueText) || "blank"}`);
      base.queueReason = reason;
      base.queueText = queueText;
      base.issueCodes = [reason];
      base.detail = detailFor(base.issueCodes);
      return base;
    }

    base.sourceKey = nextKey(parsed.skuCode);
    const occurrence = keyCount.get(parsed.skuCode) ?? 1;
    if (occurrence > 1) {
      base.parsed = parsed;
      base.issueCodes = ["duplicate_sku_in_file"];
      base.detail = detailFor(base.issueCodes);
      return base;
    }

    if (existing.skuCodes.has(parsed.skuCode) && !existing.links.has(parsed.skuCode)) {
      base.issueCodes = ["sku_already_exists"];
      base.detail = detailFor(base.issueCodes);
      return base;
    }

    base.outcome = "imported";
    if (money.ok) base.costAmount = money.amount;
    else if (money.blank) base.issueCodes.push("cost_missing");
    else base.issueCodes.push("cost_invalid");
    return base;
  });

  const shapes = new Map<string, ColourShape>();
  for (const [code, shape] of existing.colourShapes) {
    shapes.set(code, { ...shape });
  }
  for (const row of planned) {
    if (row.outcome !== "imported" || !row.parsed) continue;
    const shape = shapes.get(row.parsed.productCode) ?? { plain: false, numbered: false };
    if (row.parsed.colourNo === null) shape.plain = true;
    else shape.numbered = true;
    shapes.set(row.parsed.productCode, shape);
  }
  for (const row of planned) {
    if (row.outcome !== "imported" || !row.parsed) continue;
    const shape = shapes.get(row.parsed.productCode);
    if (shape?.plain && shape.numbered) row.issueCodes.push("mixed_colour_numbering");
    if (row.issueCodes.length > 0) {
      row.outcome = "imported_with_flag";
      row.detail = detailFor(row.issueCodes);
    }
  }

  for (const row of planned) {
    const previous = existing.links.get(row.sourceKey);
    if (previous === undefined) continue;
    if (previous === row.contentSha256) {
      row.outcome = "unchanged";
      row.issueCodes = [];
      row.detail = null;
      row.queueReason = null;
      row.costAmount = null;
      continue;
    }
    const storedCost = row.parsed ? existing.costs?.get(row.parsed.skuCode) : undefined;
    const sheetCost = parseMoney(row.cost);
    const costSame =
      storedCost !== undefined &&
      ((storedCost === null && row.cost.trim() === "") ||
        (sheetCost.ok && storedCost !== null && Number(sheetCost.amount) === Number(storedCost)));
    if (costSame) {
      row.outcome = "applied";
      row.issueCodes = [];
      row.detail = "Quantity changed. Stock is not posted by this import.";
      row.queueReason = null;
      row.costAmount = null;
      continue;
    }
    row.outcome = "changed";
    row.issueCodes = ["changed_since_last_import"];
    row.detail = detailFor(row.issueCodes);
    row.queueReason = null;
    row.costAmount = null;
  }

  return planned;
}

function queueLabel(raw: string, example: boolean): string {
  const trimmed = raw.trim();
  if (trimmed !== "") return trimmed;
  return example ? "EXAMPLE: (blank)" : "(blank)";
}

export function buildSkuReport(rows: PlannedSkuRow[]): SkuImportReport {
  const outcomes = {
    imported: 0,
    imported_with_flag: 0,
    unchanged: 0,
    changed: 0,
    applied: 0,
    review: 0,
    error: 0,
  };
  const checks = emptyChecks();
  let sourcePaisa = 0;
  let importPaisa = 0;
  let quantityPaisa = 0;
  let quantityBlank = 0;
  let quantityNegative = 0;
  let quantityNotNumeric = 0;
  const reviewRows: ImportReviewRow[] = [];

  for (const row of rows) {
    outcomes[row.outcome] += 1;
    for (const code of row.issueCodes) {
      if (code in checks) checks[code as keyof typeof checks] += 1;
    }
    const cost = parseMoney(row.cost);
    if (cost.ok) sourcePaisa += toPaisa(cost.amount);
    if ((row.outcome === "imported" || row.outcome === "imported_with_flag") && row.costAmount) {
      importPaisa += toPaisa(row.costAmount);
    }
    const quantity = parseQuantity(row.quantity);
    if (quantity === "blank") quantityBlank += 1;
    else if (quantity === "negative") {
      quantityNegative += 1;
      const signed = signedQuantityPaisa(row.quantity);
      if (signed !== null) quantityPaisa += signed;
    } else if (quantity === "not_numeric") quantityNotNumeric += 1;
    else {
      quantityPaisa += toPaisa(quantity.pieces);
    }
    if (row.outcome === "imported_with_flag" || row.outcome === "changed" || row.outcome === "review") {
      reviewRows.push({
        sheetRow: row.sheetRow,
        sourceKey: row.sourceKey,
        outcome: row.outcome,
        skuCode: row.parsed?.skuCode ?? null,
        issueCodes: row.issueCodes,
        detail: row.detail,
        sku: row.sku,
        quantity: row.quantity,
        cost: row.cost,
      });
    }
  }

  return {
    area: "skus_products",
    quantityNote: QUANTITY_NOTE,
    outcomes,
    totals: {
      cost_pkr_source: fromPaisa(sourcePaisa),
      cost_pkr_would_import: fromPaisa(importPaisa),
      quantity_pieces_source: fromPaisa(quantityPaisa),
      quantity_rows_blank: quantityBlank,
      quantity_rows_negative: quantityNegative,
      quantity_rows_not_numeric: quantityNotNumeric,
    },
    checks,
    reviewRows,
  };
}

function rowsFromSheet(rows: SheetRow[], headers: HeaderMap & { ok: true }): SkuSheetRow[] {
  return rows.map((row) => ({
    sheetRow: row.sheetRow,
    sku: row.cells[headers.sku] ?? "",
    quantity: row.cells[headers.quantity] ?? "",
    cost: row.cells[headers.cost] ?? "",
    cells: row.cells,
  }));
}

export async function runSkuImport(client: SqlClient, options: RunSkuImportOptions): Promise<SkuImportResult> {
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const sourceName = resolveSourceName(options.sourceName, example);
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
  input: {
    file: LoadedFile;
    example: boolean;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
  },
): Promise<SkuImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('skus_products', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, startedBy],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const headers = mapSkuHeaders(input.file.headers);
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

  const stockBefore = await stockMovementCount(client);
  const openingBefore = await openingReviewCount(client);
  const sheetRows = rowsFromSheet(input.file.rows, headers);
  const existing = await loadExisting(client, input.sourceName);
  const planned = planSkuSheet(sheetRows, { ...existing, example: input.example });
  const report = buildSkuReport(planned);

  if (input.mode === "apply") {
    const effectiveFrom = await karachiDate(client, input.snapshot);
    const note = input.example ? EXAMPLE_NOTE : null;
    for (const row of planned) {
      if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
        await applyImportedSku(client, { runId, sourceName: input.sourceName, row, effectiveFrom, note, startedBy });
      } else if (row.outcome === "review") {
        await applyReviewRow(client, { runId, sourceName: input.sourceName, row });
      } else if (row.outcome === "applied") {
        await updateLinkHashes(client, input.sourceName, row.sourceKey, row.contentSha256);
        await closeAutoResolvedReviews(client, {
          area: "skus_products",
          sourceName: input.sourceName,
          sourceKey: row.sourceKey,
        });
      } else if (row.outcome === "changed") {
        await insertReviewItem(client, {
          runId,
          sourceName: input.sourceName,
          sourceKey: row.sourceKey,
          issueCode: "changed_since_last_import",
          detail: row.detail,
          raw: reviewRaw(row),
        });
      }
    }
    const stockAfter = await stockMovementCount(client);
    const openingAfter = await openingReviewCount(client);
    if (stockAfter !== stockBefore || openingAfter !== openingBefore) {
      throw new Error("SKU import posted a stock movement. History imports do not move stock.");
    }
  }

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

async function finishRun(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    status: "finished" | "failed";
    report: SkuImportReport | null;
    errorSummary: string | null;
    rowsRead: number;
  },
): Promise<SkuImportResult> {
  const report = input.report;
  const rowsImported = (report?.outcomes.imported ?? 0) + (report?.outcomes.imported_with_flag ?? 0);
  const rowsUnchanged = report?.outcomes.unchanged ?? 0;
  const rowsChanged = report?.outcomes.changed ?? 0;
  const rowsToReview = (report?.outcomes.imported_with_flag ?? 0) + (report?.outcomes.changed ?? 0) + (report?.outcomes.review ?? 0);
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

async function loadExisting(client: SqlClient, sourceName: string): Promise<{
  skuCodes: Set<string>;
  colourShapes: Map<string, ColourShape>;
  links: Map<string, string>;
  costs: Map<string, string | null>;
}> {
  const skus = await client.query<{ sku_code: string }>("SELECT sku_code FROM skus");
  const costs = await client.query<{ sku_code: string; unit_cost: string | null }>(
    `SELECT DISTINCT ON (s.sku_code) s.sku_code, h.unit_cost::text AS unit_cost
     FROM skus AS s
     LEFT JOIN sku_cost_history AS h ON h.sku_id = s.id
     ORDER BY s.sku_code, h.effective_from DESC NULLS LAST, h.id DESC`,
  );
  const shapes = await client.query<{ product_code: string; plain: boolean; numbered: boolean }>(`
    SELECT p.product_code,
           bool_or(s.colour_no IS NULL) AS plain,
           bool_or(s.colour_no IS NOT NULL) AS numbered
    FROM products AS p
    JOIN skus AS s ON s.product_id = p.id
    GROUP BY p.product_code
  `);
  const links = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT DISTINCT ON (source_key) source_key, content_sha256
     FROM import_row_links
     WHERE source_name = $1
     ORDER BY source_key, (target_table = 'skus') DESC, id`,
    [sourceName],
  );
  return {
    skuCodes: new Set(skus.rows.map((row) => row.sku_code)),
    colourShapes: new Map(shapes.rows.map((row) => [row.product_code, { plain: row.plain, numbered: row.numbered }])),
    links: new Map(links.rows.map((row) => [row.source_key, row.content_sha256])),
    costs: new Map(costs.rows.map((row) => [row.sku_code, row.unit_cost])),
  };
}

async function applyImportedSku(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    row: PlannedSkuRow;
    effectiveFrom: string;
    note: string | null;
    startedBy: string | null;
  },
): Promise<void> {
  const parsed = input.row.parsed;
  if (!parsed) return;
  const productId = await upsertProduct(client, parsed, input.note);
  const sku = await client.query<{ id: string }>(
    `INSERT INTO skus (product_id, sku_code, colour_no, size_code, status, is_legacy_code, notes, created_by)
     VALUES ($1, $2, $3, NULL, 'active', $4, $5, $6)
     RETURNING id::text AS id`,
    [productId, parsed.skuCode, parsed.colourNo, parsed.isLegacyCode, input.note, input.startedBy],
  );
  const skuId = sku.rows[0]?.id;
  if (!skuId) throw new Error(`SKU ${parsed.skuCode} was not created.`);
  await insertLink(client, input, "products", productId);
  await insertLink(client, input, "skus", skuId);
  if (input.row.costAmount) {
    const cost = await client.query<{ id: string }>(
      `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, note)
       VALUES ($1, $2, $3, 'import_stock_sheet', $4)
       RETURNING id::text AS id`,
      [skuId, input.row.costAmount, input.effectiveFrom, input.note],
    );
    const costId = cost.rows[0]?.id;
    if (costId) await insertLink(client, input, "sku_cost_history", costId);
  }
  for (const issueCode of input.row.issueCodes) {
    await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: input.row.sourceKey,
      issueCode,
      detail: ISSUE_DETAIL[issueCode] ?? input.row.detail,
      raw: reviewRaw(input.row),
    });
  }
}

async function upsertProduct(client: SqlClient, parsed: ParsedSku, note: string | null): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO products (product_code, design_code, product_type, is_legacy_code, notes)
     VALUES ($1, $2, 'unstitched', $3, $4)
     ON CONFLICT (product_code) DO NOTHING
     RETURNING id::text AS id`,
    [parsed.productCode, parsed.designCode, parsed.isLegacyCode, note],
  );
  const created = inserted.rows[0]?.id;
  if (created) return created;
  const existing = await client.query<{ id: string }>(
    "SELECT id::text AS id FROM products WHERE product_code = $1",
    [parsed.productCode],
  );
  const id = existing.rows[0]?.id;
  if (!id) throw new Error(`Product ${parsed.productCode} was not created.`);
  return id;
}

async function applyReviewRow(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedSkuRow },
): Promise<void> {
  const issueCode = input.row.issueCodes[0];
  if (!issueCode) return;
  if (input.row.queueReason && input.row.queueText) {
    const rawNorm = normalizeSkuText(input.row.queueText);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
       VALUES ($1, $2, 'stock_sheet', $3)
       ON CONFLICT (raw_norm, source) DO NOTHING
       RETURNING id::text AS id`,
      [input.row.queueText, rawNorm, input.row.queueReason],
    );
    let queueId = inserted.rows[0]?.id;
    if (!queueId) {
      const existing = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM sku_review_queue WHERE raw_norm = $1 AND source = 'stock_sheet'`,
        [rawNorm],
      );
      queueId = existing.rows[0]?.id;
    }
    if (!queueId) throw new Error("The SKU review row was not created.");
    await insertLink(client, input, "sku_review_queue", queueId);
    return;
  }
  const reviewId = await insertReviewItem(client, {
    runId: input.runId,
    sourceName: input.sourceName,
    sourceKey: input.row.sourceKey,
    issueCode,
    detail: input.row.detail,
    raw: reviewRaw(input.row),
  });
  await insertLink(client, input, "import_review_items", reviewId);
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
     ) VALUES ($1, 'skus_products', $2, $3, $4, $5::jsonb, $6)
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
     WHERE area = 'skus_products' AND issue_code = $1 AND source_name = $2 AND source_key = $3`,
    [input.issueCode, input.sourceName, input.sourceKey],
  );
  const found = existing.rows[0]?.id;
  if (!found) throw new Error("The import review row was not created.");
  return found;
}

async function insertLink(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedSkuRow },
  targetTable: string,
  targetId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_links (
       import_run_id, source_name, source_key, target_table, target_id, content_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.runId, input.sourceName, input.row.sourceKey, targetTable, targetId, input.row.contentSha256],
  );
}

function reviewRaw(row: PlannedSkuRow): Record<string, unknown> {
  return {
    sku: row.sku,
    quantity: row.quantity,
    cost: row.cost,
    sheet_row: row.sheetRow,
    content_sha256: row.contentSha256,
  };
}

async function actorId(client: SqlClient): Promise<string | null> {
  const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [
    OWNER_ACTOR_EMAIL,
  ]);
  return rows.rows[0]?.id ?? null;
}

async function karachiDate(client: SqlClient, snapshot: Date): Promise<string> {
  const rows = await client.query<{ effective_from: string }>(
    `SELECT to_char(($1::timestamptz AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS effective_from`,
    [snapshot.toISOString()],
  );
  return rows.rows[0]?.effective_from ?? snapshot.toISOString().slice(0, 10);
}

async function stockMovementCount(client: SqlClient): Promise<number> {
  const rows = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_movements");
  return rows.rows[0]?.count ?? 0;
}

async function openingReviewCount(client: SqlClient): Promise<number> {
  const rows = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_opening_review");
  return rows.rows[0]?.count ?? 0;
}

async function insertFailedRun(
  client: SqlClient,
  input: {
    file: LoadedFile;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
    error: unknown;
  },
): Promise<SkuImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('skus_products', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
     RETURNING id::text AS id`,
    [
      input.sourceName,
      input.file.path,
      input.file.sha256,
      input.snapshot.toISOString(),
      input.mode,
      errorText(input.error),
      startedBy,
    ],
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
    rowsError: 0,
    report: null,
    errorSummary: errorText(input.error),
  };
}

export function skuImportUsage(): string {
  return [
    "Usage: pnpm import:skus -- --file <path.csv|xlsx> [--apply] [--snapshot <YYYY-MM-DD>] [--source <name>]",
    "Dry run is the default. It writes the run report only.",
    "--apply writes products, SKUs, and cost history. It does not post stock movements.",
    "The file has to be a local export. This command does not connect to Google Sheets, Shopify, or a courier portal.",
  ].join("\n");
}

export function exampleFilePath(): string {
  return path.join(process.cwd(), "examples", "sku-master.example.csv");
}

export { ImportFileError };
