import path from "node:path";
import { OWNER_ACTOR_EMAIL } from "@/lib/actors";
import {
  OPENING_STOCK_NOTE,
  emptyOpeningChecks,
  type ImportMode,
  type OpeningStockLine,
  type OpeningStockReport,
  type RowOutcome,
} from "@/lib/import-report";
import {
  IMPORT_LOCK_KEY,
  contentSha256,
  errorText,
  parseSkuImportArgs,
  resolveExampleFlag,
  resolveSourceName,
  type SkuImportCliArgs,
  type SqlClient,
} from "@/lib/import-run";
import { normalizeSkuText, parseSkuCode } from "@/lib/sku";
import { ImportFileError, readLocalExport, type SheetRow } from "@/lib/spreadsheet";

const EXAMPLE_NOTE = "EXAMPLE: not real Selection.pk data";

const SKU_HEADERS = new Set(["sku", "sku code", "code"]);
const QTY_HEADERS = new Set(["quantity", "qty", "counted", "counted qty", "count"]);
const LOCATION_HEADERS = new Set(["location", "location code", "loc"]);

const ISSUE_NOTE: Record<OpeningIssue, string> = {
  negative_qty: "Quantity is negative. It is not posted as opening stock.",
  blank_qty: "Quantity is blank. Blank is not zero.",
  zero_qty: "Quantity is zero. An opening balance cannot be zero, so this stays in review.",
  non_numeric_qty: "Quantity is not a whole number of pieces.",
  mixed_cell: "The quantity cell holds more than one thing. It is not posted.",
  sku_not_matched: "SKU text does not match a SKU or an alias. No SKU was created.",
  duplicate_line: "This SKU and location is on more than one line. None of the copies is posted.",
  not_counted: "This SKU has no count line at this location.",
  unknown_location: "Location is not a stock location. The line is not posted.",
};

export type OpeningIssue =
  | "negative_qty"
  | "blank_qty"
  | "zero_qty"
  | "non_numeric_qty"
  | "mixed_cell"
  | "sku_not_matched"
  | "duplicate_line"
  | "not_counted"
  | "unknown_location";

export type CountDisposition = "opening" | "review" | "adjustment" | "matched";

export type QtyClass =
  | { kind: "blank" }
  | { kind: "zero" }
  | { kind: "negative" }
  | { kind: "positive"; qty: number }
  | { kind: "mixed" }
  | { kind: "non_numeric" };

export type OpeningCountInput = {
  sheetRow: number;
  sourceKey: string;
  skuText: string;
  locationText: string;
  qtyText: string;
};

export type PlannedOpeningLine = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: RowOutcome;
  disposition: CountDisposition;
  issue: OpeningIssue | null;
  issueCodes: string[];
  detail: string;
  skuText: string;
  skuId: string | null;
  skuCode: string | null;
  locationText: string;
  locationId: string | null;
  qtyText: string;
  countedQty: number | null;
  onHandQty: number | null;
  differenceQty: number | null;
  queueReason: "blank_or_missing" | "bad_format" | "not_in_sku_master" | null;
  note: string;
};

export type OpeningPlanCatalog = {
  sourceName: string;
  skus: { id: string; skuCode: string; status: string }[];
  aliases: { skuId: string; aliasNorm: string }[];
  locations: { id: string; code: string }[];
  onHand: { skuId: string; locationCode: string; qty: number; movementCount: number }[];
  links: ReadonlyMap<string, string>;
  example: boolean;
  includeMissing: boolean;
};

export class OpeningStockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpeningStockError";
  }
}

type HeaderMap =
  | { ok: true; sku: string; quantity: string; location: string | null }
  | { ok: false; error: string };

export function mapOpeningHeaders(headers: string[]): HeaderMap {
  let sku: string | null = null;
  let quantity: string | null = null;
  let location: string | null = null;
  for (const header of headers) {
    const key = header.trim().toLowerCase().replace(/\s+/g, " ");
    if (SKU_HEADERS.has(key)) {
      if (sku) return { ok: false, error: "The file has two SKU columns." };
      sku = header;
    } else if (QTY_HEADERS.has(key)) {
      if (quantity) return { ok: false, error: "The file has two Quantity columns." };
      quantity = header;
    } else if (LOCATION_HEADERS.has(key)) {
      if (location) return { ok: false, error: "The file has two Location columns." };
      location = header;
    }
  }
  if (!sku) return { ok: false, error: "The file needs a SKU column." };
  if (!quantity) return { ok: false, error: "The file needs a Quantity column." };
  return { ok: true, sku, quantity, location };
}

export function classifyCountedQty(raw: string): QtyClass {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "blank" };
  const compact = trimmed.replace(/,/g, "").replace(/\s+/g, "");
  if (/^[+-]?\d+$/.test(compact)) {
    const qty = Number(compact);
    if (!Number.isSafeInteger(qty) || Math.abs(qty) > 1_000_000) return { kind: "non_numeric" };
    if (qty < 0) return { kind: "negative" };
    if (qty === 0) return { kind: "zero" };
    return { kind: "positive", qty };
  }
  if (/\d/.test(trimmed) && /[A-Za-z/]/.test(trimmed)) return { kind: "mixed" };
  return { kind: "non_numeric" };
}

export function openingLineKey(sourceName: string, sheetRow: number): string {
  return `sheet_opening:${sourceName}:r${sheetRow}`;
}

export function openingMissingKey(sourceName: string, locationCode: string, skuCode: string): string {
  return `opening:not-counted:${sourceName}:${locationCode}:${skuCode}`;
}

function lineHash(sku: string, location: string, qty: string): string {
  return contentSha256({ location: location.trim(), quantity: qty.trim(), sku: sku.trim() });
}

function storedSkuText(raw: string, example: boolean, matched: boolean): string {
  const trimmed = raw.trim();
  if (matched) return trimmed;
  if (trimmed === "") return example ? "EXAMPLE: (blank)" : "(blank)";
  if (!example || trimmed.startsWith("EXAMPLE:")) return trimmed;
  return `EXAMPLE: ${trimmed}`;
}

function withExample(detail: string, example: boolean): string {
  if (!example || detail.startsWith("EXAMPLE:")) return detail;
  return `EXAMPLE: ${detail}`;
}

function queueReasonFor(raw: string, matched: boolean): PlannedOpeningLine["queueReason"] {
  if (matched) return null;
  const norm = normalizeSkuText(raw);
  if (norm === "" || norm.includes("SKU MISSING")) return "blank_or_missing";
  if (!parseSkuCode(raw)) return "bad_format";
  return "not_in_sku_master";
}

function onHandKey(skuId: string, locationCode: string): string {
  return `${skuId}\0${locationCode}`;
}

export function planOpeningCount(rows: OpeningCountInput[], catalog: OpeningPlanCatalog): PlannedOpeningLine[] {
  const skuByCode = new Map(catalog.skus.map((sku) => [sku.skuCode, sku]));
  const skuById = new Map(catalog.skus.map((sku) => [sku.id, sku]));
  const aliasToSku = new Map(catalog.aliases.map((alias) => [alias.aliasNorm, alias.skuId]));
  const locationByCode = new Map(catalog.locations.map((location) => [location.code, location.id]));
  const onHand = new Map(
    catalog.onHand.map((row) => [onHandKey(row.skuId, row.locationCode), row]),
  );

  type Resolved = {
    input: OpeningCountInput;
    locationCode: string;
    locationId: string | null;
    locationKnown: boolean;
    skuId: string | null;
    skuCode: string | null;
    matched: boolean;
    queueReason: PlannedOpeningLine["queueReason"];
    qty: QtyClass;
    storedSku: string;
  };

  const resolved: Resolved[] = rows.map((input) => {
    const trimmedLocation = input.locationText.trim();
    const locationCode = (trimmedLocation === "" ? "WH" : trimmedLocation).toUpperCase();
    const locationId = locationByCode.get(locationCode) ?? null;
    const parsed = parseSkuCode(input.skuText);
    const byCode = parsed ? skuByCode.get(parsed.skuCode) : undefined;
    const aliasId = aliasToSku.get(normalizeSkuText(input.skuText));
    const sku = byCode ?? (aliasId ? skuById.get(aliasId) : undefined);
    const matched = sku !== undefined;
    return {
      input,
      locationCode,
      locationId,
      locationKnown: locationId !== null,
      skuId: sku?.id ?? null,
      skuCode: sku?.skuCode ?? null,
      matched,
      queueReason: queueReasonFor(input.skuText, matched),
      qty: classifyCountedQty(input.qtyText),
      storedSku: storedSkuText(input.skuText, catalog.example, matched),
    };
  });

  const groups = new Map<string, Resolved[]>();
  for (const row of resolved) {
    const place = row.locationKnown ? row.locationCode : `unknown:${row.locationCode}`;
    const who = row.skuId ? `sku:${row.skuId}` : `text:${normalizeSkuText(row.input.skuText)}`;
    const key = `${who}|${place}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const duplicateKeys = new Set<string>();
  for (const [key, list] of groups) {
    if (list.length > 1) duplicateKeys.add(key);
  }

  const covered = new Map<string, Set<string>>();
  const planned: PlannedOpeningLine[] = resolved.map((row) => {
    const place = row.locationKnown ? row.locationCode : `unknown:${row.locationCode}`;
    const who = row.skuId ? `sku:${row.skuId}` : `text:${normalizeSkuText(row.input.skuText)}`;
    const duplicate = duplicateKeys.has(`${who}|${place}`);
    if (row.locationKnown && row.skuId) {
      const set = covered.get(row.locationCode) ?? new Set<string>();
      set.add(row.skuId);
      covered.set(row.locationCode, set);
    }
    return finishLine(row, duplicate, catalog, onHand);
  });

  if (catalog.includeMissing) {
    const locationsInCount = new Map<string, string>();
    for (const row of resolved) {
      if (row.locationKnown && row.locationId) locationsInCount.set(row.locationCode, row.locationId);
    }
    for (const [locationCode, locationId] of locationsInCount) {
      const seen = covered.get(locationCode) ?? new Set<string>();
      for (const sku of catalog.skus) {
        if (sku.status !== "active" || seen.has(sku.id)) continue;
        const hand = onHand.get(onHandKey(sku.id, locationCode));
        const detail = ISSUE_NOTE.not_counted;
        const sourceKey = openingMissingKey(catalog.sourceName, locationCode, sku.skuCode);
        const hash = lineHash(sku.skuCode, locationCode, "");
        planned.push(
          applyLink(
            {
              sheetRow: 0,
              sourceKey,
              contentSha256: hash,
              disposition: "review",
              issue: "not_counted",
              issueCodes: ["not_counted"],
              detail,
              skuText: sku.skuCode,
              skuId: sku.id,
              skuCode: sku.skuCode,
              locationText: locationCode,
              locationId,
              qtyText: "",
              countedQty: null,
              onHandQty: hand?.qty ?? 0,
              differenceQty: null,
              queueReason: null,
              note: withExample(detail, catalog.example),
            },
            catalog.links,
          ),
        );
      }
    }
  }

  return planned;
}

function finishLine(
  row: {
    input: OpeningCountInput;
    locationCode: string;
    locationId: string | null;
    locationKnown: boolean;
    skuId: string | null;
    skuCode: string | null;
    matched: boolean;
    queueReason: PlannedOpeningLine["queueReason"];
    qty: QtyClass;
    storedSku: string;
  },
  duplicate: boolean,
  catalog: OpeningPlanCatalog,
  onHand: Map<string, { qty: number; movementCount: number }>,
): PlannedOpeningLine {
  let issue: OpeningIssue | null = null;
  if (!row.locationKnown) issue = "unknown_location";
  else if (duplicate) issue = "duplicate_line";
  else if (row.qty.kind === "blank") issue = "blank_qty";
  else if (row.qty.kind === "zero") issue = "zero_qty";
  else if (row.qty.kind === "negative") issue = "negative_qty";
  else if (row.qty.kind === "mixed") issue = "mixed_cell";
  else if (row.qty.kind === "non_numeric") issue = "non_numeric_qty";
  else if (!row.matched) issue = "sku_not_matched";

  const hand =
    row.skuId && row.locationKnown ? onHand.get(onHandKey(row.skuId, row.locationCode)) : undefined;
  const countedQty = row.qty.kind === "positive" ? row.qty.qty : row.qty.kind === "zero" ? 0 : null;
  let disposition: CountDisposition = "review";
  let differenceQty: number | null = null;
  const onHandQty = row.skuId && row.locationKnown ? (hand?.qty ?? 0) : null;

  if (!issue && row.qty.kind === "positive" && row.skuId && row.locationId) {
    if ((hand?.movementCount ?? 0) > 0) {
      const diff = row.qty.qty - (hand?.qty ?? 0);
      if (diff === 0) {
        disposition = "matched";
        differenceQty = 0;
      } else {
        disposition = "adjustment";
        differenceQty = diff;
      }
    } else {
      disposition = "opening";
    }
  }

  const parts: string[] = [];
  if (issue) parts.push(ISSUE_NOTE[issue]);
  if (disposition === "opening" && countedQty !== null) {
    parts.push(`Counted ${countedQty}. Approval posts one opening balance.`);
  }
  if (disposition === "adjustment" && countedQty !== null && differenceQty !== null) {
    parts.push(
      `On hand is ${onHandQty ?? 0}. Counted ${countedQty}. Difference ${differenceQty} waits for adjustment approval. A second opening balance is not posted.`,
    );
  }
  if (disposition === "matched" && countedQty !== null) {
    parts.push(`Counted ${countedQty} matches on hand. Nothing new is posted.`);
  }
  const detail = parts.join(" ");
  const hash = lineHash(row.input.skuText, row.input.locationText, row.input.qtyText);
  return applyLink(
    {
      sheetRow: row.input.sheetRow,
      sourceKey: row.input.sourceKey,
      contentSha256: hash,
      disposition,
      issue,
      issueCodes: issue ? [issue] : [],
      detail,
      skuText: row.storedSku,
      skuId: row.skuId,
      skuCode: row.skuCode,
      locationText: row.locationCode,
      locationId: row.locationId,
      qtyText: row.input.qtyText.trim(),
      countedQty,
      onHandQty,
      differenceQty,
      queueReason: row.queueReason,
      note: withExample(detail, catalog.example),
    },
    catalog.links,
  );
}

function applyLink(
  line: Omit<PlannedOpeningLine, "outcome">,
  links: ReadonlyMap<string, string>,
): PlannedOpeningLine {
  const previous = links.get(line.sourceKey);
  let outcome: RowOutcome;
  if (previous === undefined) outcome = line.disposition === "review" ? "review" : "imported";
  else if (previous === line.contentSha256) outcome = "unchanged";
  else outcome = "changed";
  const issueCodes = [...line.issueCodes];
  if (outcome === "changed") issueCodes.push("changed_since_last_import");
  return { ...line, outcome, issueCodes };
}

export function buildOpeningReport(rows: PlannedOpeningLine[]): OpeningStockReport {
  const outcomes = {
    imported: 0,
    imported_with_flag: 0,
    unchanged: 0,
    changed: 0,
    applied: 0,
    review: 0,
    error: 0,
  };
  const checks = emptyOpeningChecks();
  let piecesOpening = 0;
  let piecesDifference = 0;
  const lines: OpeningStockLine[] = [];

  for (const row of rows) {
    outcomes[row.outcome] += 1;
    if (row.issue && row.issue in checks) checks[row.issue] += 1;
    if (row.disposition === "opening") {
      checks.opening += 1;
      if (row.outcome === "imported") piecesOpening += row.countedQty ?? 0;
    } else if (row.disposition === "adjustment") {
      checks.adjustment += 1;
      if (row.outcome === "imported") piecesDifference += row.differenceQty ?? 0;
    } else if (row.disposition === "matched") checks.matched += 1;
    if (row.outcome === "changed") checks.changed_since_last_import += 1;
    lines.push({
      sheetRow: row.sheetRow,
      sourceKey: row.sourceKey,
      outcome: row.outcome,
      disposition: row.disposition,
      issueCodes: row.issueCodes,
      detail: row.detail,
      sku: row.skuText,
      skuCode: row.skuCode,
      location: row.locationText,
      quantity: row.qtyText,
      onHand: row.onHandQty,
      difference: row.differenceQty,
    });
  }

  return {
    area: "opening_stock",
    stockNote: OPENING_STOCK_NOTE,
    outcomes,
    totals: {
      pieces_opening: piecesOpening,
      pieces_adjustment_difference: piecesDifference,
      not_counted: checks.not_counted,
    },
    checks,
    lines,
    source_summary: {
      rows_read: lines.length,
      lines: lines.map((line) => ({
        sku: line.sku,
        sku_code: line.skuCode,
        location: line.location,
        quantity: line.disposition === "review" ? null : countQuantity(line.quantity),
        disposition: line.disposition,
        source_key: line.sourceKey,
        issue_codes: line.issueCodes,
      })),
    },
  };
}

function countQuantity(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const qty = Number(text);
  return Number.isSafeInteger(qty) ? qty : null;
}

export type OpeningStockResult = {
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
  report: OpeningStockReport | null;
  errorSummary: string | null;
  sessionId: string | null;
};

export type RunOpeningStockOptions = {
  filePath: string;
  mode?: ImportMode;
  sourceName?: string;
  snapshotTakenAt?: Date;
  example?: boolean;
  sheetName?: string;
  manageTransaction?: boolean;
};

export async function runOpeningStockImport(
  client: SqlClient,
  options: RunOpeningStockOptions,
): Promise<OpeningStockResult> {
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const sourceName = resolveSourceName(options.sourceName ?? "Physical count", example);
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
): Promise<OpeningStockResult> {
  const startedBy = await actorId(client, OWNER_ACTOR_EMAIL);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('opening_stock', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [
      input.sourceName,
      input.file.path,
      input.file.sha256,
      input.snapshot.toISOString(),
      input.mode,
      startedBy,
    ],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const headers = mapOpeningHeaders(input.file.headers);
  if (!headers.ok) {
    return finishRun(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      status: "failed",
      report: null,
      errorSummary: headers.error,
      rowsRead: 0,
      sessionId: null,
    });
  }

  const inputs = rowsFromSheet(input.file.rows, headers, input.sourceName);
  const catalog = await loadCatalog(client, input.sourceName, input.example, true);
  const planned = planOpeningCount(inputs, catalog);
  const report = buildOpeningReport(planned);

  let sessionId: string | null = null;
  if (input.mode === "apply") {
    const movementsBefore = await countOf(client, "stock_movements");
    const syncBefore = await countOf(client, "shopify_inventory_sync");
    sessionId = await applyPlan(client, {
      planned,
      sourceName: input.sourceName,
      snapshot: input.snapshot,
      example: input.example,
      runId,
      actorId: startedBy,
    });
    const movementsAfter = await countOf(client, "stock_movements");
    const syncAfter = await countOf(client, "shopify_inventory_sync");
    if (movementsAfter !== movementsBefore || syncAfter !== syncBefore) {
      throw new Error("Opening-stock import posted stock or queued Shopify before approval.");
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
    sessionId,
  });
}

function rowsFromSheet(rows: SheetRow[], headers: HeaderMap & { ok: true }, sourceName: string): OpeningCountInput[] {
  return rows.map((row) => ({
    sheetRow: row.sheetRow,
    sourceKey: openingLineKey(sourceName, row.sheetRow),
    skuText: row.cells[headers.sku] ?? "",
    locationText: headers.location ? (row.cells[headers.location] ?? "") : "",
    qtyText: row.cells[headers.quantity] ?? "",
  }));
}

async function applyPlan(
  client: SqlClient,
  input: {
    planned: PlannedOpeningLine[];
    sourceName: string;
    snapshot: Date;
    example: boolean;
    runId: string;
    actorId: string | null;
  },
): Promise<string> {
  const existing = await client.query<{ id: string; status: string; snapshot_taken_at: Date }>(
    `SELECT id::text, status::text, snapshot_taken_at
     FROM stock_count_sessions
     WHERE source_name = $1
     FOR UPDATE`,
    [input.sourceName],
  );
  const session = existing.rows[0];
  if (session?.status === "approved") {
    await recordApprovedDelta(client, {
      sessionId: session.id,
      planned: input.planned,
      snapshot: session.snapshot_taken_at,
      sourceName: input.sourceName,
      runId: input.runId,
    });
    return session.id;
  }

  let sessionId = session?.id;
  const snapshot = session?.snapshot_taken_at ?? input.snapshot;
  if (!sessionId) {
    if (!input.actorId) throw new OpeningStockError("The owner placeholder user is missing. Run migrations.");
    const created = await client.query<{ id: string }>(
      `INSERT INTO stock_count_sessions (
         status, source_name, snapshot_taken_at, import_run_id, notes, created_by, submitted_by, submitted_at
       ) VALUES (
         'submitted', $1, $2, $3, $4, $5, $5, now()
       )
       RETURNING id::text AS id`,
      [
        input.sourceName,
        input.snapshot.toISOString(),
        input.runId,
        input.example ? EXAMPLE_NOTE : null,
        input.actorId,
      ],
    );
    sessionId = created.rows[0]?.id;
    if (!sessionId) throw new Error("The count session was not created.");
  } else {
    await client.query(
      `UPDATE stock_count_sessions SET import_run_id = $2 WHERE id = $1::bigint`,
      [sessionId, input.runId],
    );
  }

  await replaceSessionLines(client, {
    sessionId,
    planned: input.planned,
    snapshot,
    sourceName: input.sourceName,
    runId: input.runId,
    writeReviews: true,
  });
  return sessionId;
}

async function recordApprovedDelta(
  client: SqlClient,
  input: {
    sessionId: string;
    planned: PlannedOpeningLine[];
    snapshot: Date;
    sourceName: string;
    runId: string;
  },
): Promise<void> {
  for (const line of input.planned) {
    if (line.outcome === "unchanged") continue;
    const detail = `${line.detail} This count is already approved. Posted stock was left as it is.`;
    await insertImportReview(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: line.sourceKey,
      issueCode: line.outcome === "changed" ? "changed_since_last_import" : "count_already_approved",
      detail,
      raw: reviewRaw(line),
    });
    if (line.issue) {
      await upsertOpeningReview(client, line, input.snapshot);
    }
  }
}

async function replaceSessionLines(
  client: SqlClient,
  input: {
    sessionId: string;
    planned: PlannedOpeningLine[];
    snapshot: Date;
    sourceName: string;
    runId: string | null;
    writeReviews: boolean;
  },
): Promise<void> {
  const newKeys = input.planned.map((line) => line.sourceKey);
  if (input.writeReviews) {
    await client.query(
      `DELETE FROM stock_opening_review
       WHERE status = 'open'
         AND snapshot_taken_at = $1
         AND source_key IN (SELECT source_key FROM stock_count_lines WHERE session_id = $2::bigint)
         AND NOT (source_key = ANY($3::text[]))`,
      [input.snapshot, input.sessionId, newKeys],
    );
  }
  if (input.runId) {
    await client.query(
      `DELETE FROM import_row_links
       WHERE source_name = $1
         AND target_table IN ('stock_count_lines', 'stock_opening_review')`,
      [input.sourceName],
    );
  }
  await client.query(`DELETE FROM stock_count_lines WHERE session_id = $1::bigint`, [input.sessionId]);

  for (const line of input.planned) {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO stock_count_lines (
         session_id, sku_text, sku_id, location_text, location_id, qty_text, counted_qty,
         source_key, sheet_row, disposition, issue, on_hand_qty, difference_qty, note
       ) VALUES (
         $1::bigint, $2, $3::bigint, $4, $5::bigint, $6, $7,
         $8, $9, $10::stock_count_disposition, $11::stock_opening_issue, $12, $13, $14
       )
       RETURNING id::text AS id`,
      [
        input.sessionId,
        line.skuText,
        line.skuId,
        line.locationText,
        line.locationId,
        line.qtyText,
        line.countedQty,
        line.sourceKey,
        line.sheetRow,
        line.disposition,
        line.issue,
        line.onHandQty,
        line.differenceQty,
        line.note,
      ],
    );
    const lineId = inserted.rows[0]?.id;
    if (!lineId) throw new Error("The count line was not saved.");
    if (input.runId) {
      await insertLink(client, input.runId, input.sourceName, line, "stock_count_lines", lineId);
    }
    if (input.writeReviews && line.issue) {
      const reviewId = await upsertOpeningReview(client, line, input.snapshot);
      if (input.runId) {
        await insertLink(client, input.runId, input.sourceName, line, "stock_opening_review", reviewId);
      }
    }
    if (input.writeReviews && line.queueReason) {
      await queueUnknownSku(client, line);
    }
    if (input.runId && line.outcome === "changed") {
      await insertImportReview(client, {
        runId: input.runId,
        sourceName: input.sourceName,
        sourceKey: line.sourceKey,
        issueCode: "changed_since_last_import",
        detail: `${line.detail} The count is not approved yet, so the line was refreshed from the file. Stock was not posted.`,
        raw: reviewRaw(line),
      });
    }
  }
}

async function upsertOpeningReview(client: SqlClient, line: PlannedOpeningLine, snapshot: Date): Promise<string> {
  if (!line.issue) throw new Error("A review row needs an issue.");
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO stock_opening_review (
       sheet_sku_text, sheet_qty_text, issue, sku_id, location_id, source_key, status, note, snapshot_taken_at
     ) VALUES (
       $1, $2, $3::stock_opening_issue, $4::bigint, $5::bigint, $6, 'open', $7, $8
     )
     ON CONFLICT (source_key, snapshot_taken_at) DO UPDATE
       SET sheet_sku_text = EXCLUDED.sheet_sku_text,
           sheet_qty_text = EXCLUDED.sheet_qty_text,
           issue = EXCLUDED.issue,
           sku_id = EXCLUDED.sku_id,
           location_id = EXCLUDED.location_id,
           note = EXCLUDED.note
       WHERE stock_opening_review.status = 'open'
     RETURNING id::text AS id`,
    [
      line.skuText,
      line.qtyText,
      line.issue,
      line.skuId,
      line.locationId,
      line.sourceKey,
      line.note,
      snapshot,
    ],
  );
  const id = inserted.rows[0]?.id;
  if (id) return id;
  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM stock_opening_review
     WHERE source_key = $1 AND snapshot_taken_at = $2`,
    [line.sourceKey, snapshot],
  );
  const found = existing.rows[0]?.id;
  if (!found) throw new Error("The opening review row was not saved.");
  return found;
}

async function queueUnknownSku(client: SqlClient, line: PlannedOpeningLine): Promise<void> {
  if (!line.queueReason) return;
  const rawNorm = normalizeSkuText(line.skuText);
  await client.query(
    `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
     VALUES ($1, $2, 'stock_sheet', $3)
     ON CONFLICT (raw_norm, source) DO NOTHING`,
    [line.skuText, rawNorm, line.queueReason],
  );
}

async function insertLink(
  client: SqlClient,
  runId: string,
  sourceName: string,
  line: PlannedOpeningLine,
  targetTable: string,
  targetId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_links (
       import_run_id, source_name, source_key, target_table, target_id, content_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [runId, sourceName, line.sourceKey, targetTable, targetId, line.contentSha256],
  );
}

async function insertImportReview(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    sourceKey: string;
    issueCode: string;
    detail: string;
    raw: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO import_review_items (
       import_run_id, area, issue_code, source_name, source_key, raw_values, detail
     ) VALUES ($1, 'opening_stock', $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
       SET raw_values = EXCLUDED.raw_values,
           detail = EXCLUDED.detail,
           import_run_id = EXCLUDED.import_run_id
       WHERE import_review_items.status = 'open'`,
    [input.runId, input.issueCode, input.sourceName, input.sourceKey, JSON.stringify(input.raw), input.detail],
  );
}

function reviewRaw(line: PlannedOpeningLine): Record<string, unknown> {
  return {
    sku: line.skuText,
    location: line.locationText,
    quantity: line.qtyText,
    sheet_row: line.sheetRow,
    disposition: line.disposition,
    content_sha256: line.contentSha256,
  };
}

async function loadCatalog(
  client: SqlClient,
  sourceName: string,
  example: boolean,
  includeMissing: boolean,
): Promise<OpeningPlanCatalog> {
  const skus = await client.query<{ id: string; sku_code: string; status: string }>(
    "SELECT id::text, sku_code, status::text FROM skus",
  );
  const aliases = await client.query<{ sku_id: string; alias_norm: string }>(
    "SELECT sku_id::text, alias_norm FROM sku_aliases",
  );
  const locations = await client.query<{ id: string; code: string }>(
    "SELECT id::text, code FROM stock_locations WHERE is_active",
  );
  const hands = await client.query<{ sku_id: string; location_code: string; qty: number; movement_count: number }>(`
    SELECT
      m.sku_id::text,
      l.code AS location_code,
      count(*)::int AS movement_count,
      coalesce(sum(m.qty) FILTER (
        WHERE m.approval_status IS NULL OR m.approval_status = 'approved'
      ), 0)::int AS qty
    FROM stock_movements AS m
    JOIN stock_locations AS l ON l.id = m.location_id
    WHERE m.approval_status IS NULL OR m.approval_status IS DISTINCT FROM 'rejected'
    GROUP BY m.sku_id, l.code
  `);
  const links = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT source_key, content_sha256
     FROM import_row_links
     WHERE source_name = $1 AND target_table = 'stock_count_lines'`,
    [sourceName],
  );
  return {
    sourceName,
    skus: skus.rows.map((row) => ({ id: row.id, skuCode: row.sku_code, status: row.status })),
    aliases: aliases.rows.map((row) => ({ skuId: row.sku_id, aliasNorm: row.alias_norm })),
    locations: locations.rows,
    onHand: hands.rows.map((row) => ({
      skuId: row.sku_id,
      locationCode: row.location_code,
      qty: row.qty,
      movementCount: row.movement_count,
    })),
    links: new Map(links.rows.map((row) => [row.source_key, row.content_sha256])),
    example,
    includeMissing,
  };
}

async function finishRun(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    status: "finished" | "failed";
    report: OpeningStockReport | null;
    errorSummary: string | null;
    rowsRead: number;
    sessionId: string | null;
  },
): Promise<OpeningStockResult> {
  const report = input.report;
  const rowsImported = report?.outcomes.imported ?? 0;
  const rowsUnchanged = report?.outcomes.unchanged ?? 0;
  const rowsChanged = report?.outcomes.changed ?? 0;
  const rowsToReview = (report?.outcomes.review ?? 0) + rowsChanged;
  const rowsError = input.status === "failed" ? 1 : 0;
  await client.query(
    `UPDATE import_runs
     SET status = $2,
         rows_read = $3,
         rows_imported = $4,
         rows_unchanged = $5,
         rows_changed = $6,
         rows_to_review = $7,
         rows_error = $10,
         dry_run_report = $8::jsonb,
         error_summary = $9,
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
      report ? JSON.stringify(report) : null,
      input.errorSummary,
      rowsError,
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
    sessionId: input.sessionId,
  };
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
): Promise<OpeningStockResult> {
  const startedBy = await actorId(client, OWNER_ACTOR_EMAIL);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('opening_stock', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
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
    sessionId: null,
  };
}

async function actorId(client: SqlClient, email: string): Promise<string | null> {
  const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [email]);
  return rows.rows[0]?.id ?? null;
}

async function countOf(client: SqlClient, table: "stock_movements" | "shopify_inventory_sync"): Promise<number> {
  const rows = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
  return rows.rows[0]?.count ?? 0;
}

type SessionRow = {
  id: string;
  status: string;
  source_name: string;
  notes: string | null;
  snapshot_taken_at: Date;
};

async function lockSession(client: SqlClient, sessionId: string): Promise<SessionRow> {
  const rows = await client.query<SessionRow>(
    `SELECT id::text, status::text, source_name, notes, snapshot_taken_at
     FROM stock_count_sessions
     WHERE id = $1::bigint
     FOR UPDATE`,
    [sessionId],
  );
  const session = rows.rows[0];
  if (!session) throw new OpeningStockError("That count was not found.");
  return session;
}

function sessionIsExample(session: SessionRow): boolean {
  return session.source_name.startsWith("EXAMPLE:") || (session.notes ?? "").startsWith("EXAMPLE:");
}

export async function createDraftSession(
  client: SqlClient,
  input: { actorId: string; notes?: string; example?: boolean },
): Promise<string> {
  const notesIn = input.notes?.trim() ?? "";
  const example = input.example === true || notesIn.startsWith("EXAMPLE:");
  const notes = example
    ? notesIn.startsWith("EXAMPLE:")
      ? notesIn
      : `EXAMPLE: ${notesIn || "draft physical count. Not approved, so it posts no stock."}`
    : notesIn || null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO stock_count_sessions (status, source_name, snapshot_taken_at, notes, created_by)
     VALUES (
       'draft',
       CASE WHEN $1::boolean THEN 'EXAMPLE: count ' ELSE 'Count ' END || gen_random_uuid()::text,
       now(),
       $2,
       $3::bigint
     )
     RETURNING id::text AS id`,
    [example, notes, input.actorId],
  );
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error("The count session was not created.");
  return id;
}

export async function addDraftLine(
  client: SqlClient,
  input: { sessionId: string; skuText: string; locationCode: string; qtyText: string },
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
  const session = await lockSession(client, input.sessionId);
  if (session.status !== "draft") {
    throw new OpeningStockError("Lines can be added only while the count is a draft.");
  }
  if (input.skuText.trim() === "" && input.qtyText.trim() === "") {
    throw new OpeningStockError("Enter a SKU or a quantity.");
  }
  const movementsBefore = await countOf(client, "stock_movements");
  const existing = await loadDraftInputs(client, session.id);
  const nextRow = existing.reduce((max, row) => Math.max(max, row.sheetRow), 0) + 1;
  const inputs: OpeningCountInput[] = [
    ...existing,
    {
      sheetRow: nextRow,
      sourceKey: `screen:${session.id}:r${nextRow}`,
      skuText: input.skuText,
      locationText: input.locationCode,
      qtyText: input.qtyText,
    },
  ];
  const catalog = await loadCatalog(client, session.source_name, sessionIsExample(session), false);
  const planned = planOpeningCount(inputs, catalog);
  await replaceSessionLines(client, {
    sessionId: session.id,
    planned,
    snapshot: session.snapshot_taken_at,
    sourceName: session.source_name,
    runId: null,
    writeReviews: false,
  });
  if ((await countOf(client, "stock_movements")) !== movementsBefore) {
    throw new Error("Saving a draft count line posted stock.");
  }
}

export async function submitCountSession(client: SqlClient, input: { sessionId: string; actorId: string }): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
  const session = await lockSession(client, input.sessionId);
  if (session.status !== "draft") {
    throw new OpeningStockError("This count is already submitted.");
  }
  const movementsBefore = await countOf(client, "stock_movements");
  const syncBefore = await countOf(client, "shopify_inventory_sync");
  const existing = await loadDraftInputs(client, session.id);
  const catalog = await loadCatalog(client, session.source_name, sessionIsExample(session), true);
  const planned = planOpeningCount(existing, catalog);
  await replaceSessionLines(client, {
    sessionId: session.id,
    planned,
    snapshot: session.snapshot_taken_at,
    sourceName: session.source_name,
    runId: null,
    writeReviews: true,
  });
  await client.query(
    `UPDATE stock_count_sessions
     SET status = 'submitted', submitted_by = $2::bigint, submitted_at = now()
     WHERE id = $1::bigint AND status = 'draft'`,
    [session.id, input.actorId],
  );
  if (
    (await countOf(client, "stock_movements")) !== movementsBefore ||
    (await countOf(client, "shopify_inventory_sync")) !== syncBefore
  ) {
    throw new Error("Submitting a count posted stock or queued Shopify.");
  }
}

export async function approveCountSession(client: SqlClient, input: { sessionId: string; actorId: string }): Promise<void> {
  await client.query(`SELECT approve_stock_count_session($1::bigint, $2::bigint)`, [
    input.sessionId,
    input.actorId,
  ]);
}

async function loadDraftInputs(client: SqlClient, sessionId: string): Promise<OpeningCountInput[]> {
  const rows = await client.query<{
    sheet_row: number | null;
    source_key: string;
    sku_text: string;
    location_text: string;
    qty_text: string | null;
  }>(
    `SELECT sheet_row, source_key, sku_text, location_text, qty_text
     FROM stock_count_lines
     WHERE session_id = $1::bigint
       AND source_key NOT LIKE 'opening:not-counted:%'
     ORDER BY sheet_row, id`,
    [sessionId],
  );
  return rows.rows.map((row, index) => ({
    sheetRow: row.sheet_row ?? index + 1,
    sourceKey: row.source_key,
    skuText: row.sku_text,
    locationText: row.location_text,
    qtyText: row.qty_text ?? "",
  }));
}

export function openingStockUsage(): string {
  return [
    "Usage: pnpm import:opening-stock -- --file <path.csv|xlsx> [--apply] [--snapshot YYYY-MM-DD] [--source <name>]",
    "Dry run is the default. It writes the run report only.",
    "--apply saves a submitted physical count. It does not post stock.",
    "A manager or the owner approves the count. That posts one opening balance per SKU and location.",
    "The file has to be a local export. This command does not connect to Google Sheets, Shopify, or a courier portal.",
  ].join("\n");
}

export function exampleOpeningStockPath(): string {
  return path.join(process.cwd(), "examples", "opening-stock.example.csv");
}

export { parseSkuImportArgs, type SkuImportCliArgs, ImportFileError };
