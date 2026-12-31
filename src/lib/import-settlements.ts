import path from "node:path";
import { ACCOUNTANT_ACTOR_EMAIL } from "@/lib/actors";
import {
  SETTLEMENT_PORTAL_NOTE,
  emptySettlementChecks,
  type ImportMode,
  type SettlementImportReport,
  type SettlementReviewRow,
} from "@/lib/import-report";
import {
  IMPORT_LOCK_KEY,
  errorText,
  resolveExampleFlag,
  type SqlClient,
} from "@/lib/import-run";
import { canonicalCourierCode } from "@/lib/courier-sheet";
import { parseMoney } from "@/lib/import-skus";
import { ImportFileError, parseTabularBytes, readLocalExport } from "@/lib/spreadsheet";
import {
  annotateMatch,
  detectStatementFormat,
  fileSourceKey,
  fromPaisa,
  isFileKind,
  isStatementFormat,
  lineNet,
  normalizeSettlementCn,
  planSettlementLines,
  sumImported,
  toPaisa,
  type CnMatch,
  type PlannedLine,
  type SettlementFileKind,
  type StatementFormat,
} from "@/lib/settlement-sheet";

const EXAMPLE_NOTE = "EXAMPLE: not a real courier statement";

const ISSUE_FOR_QUEUE = new Set(["unmatched_cn", "cn_pending_prepaid", "reverse_pickup", "ambiguous_cn"]);

export type SettlementImportArgs = {
  filePath: string;
  mode: ImportMode;
  courier: StatementFormat;
  accountNo: string;
  statementRef: string;
  statementDate: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  invoiceNo: string | null;
  courierStatus: string | null;
  net: string | null;
  grossCod: string | null;
  charges: string | null;
  taxes: string | null;
  adjustments: string | null;
  ibftFee: string | null;
  adjustment: string | null;
  adjustmentNote: string | null;
  fileKind: SettlementFileKind;
  replace: boolean;
  received: boolean;
  sourceName?: string;
  snapshotTakenAt?: Date;
  sheetName?: string;
  /** Uploaded bytes. When set, the importer does not read a local path. */
  fileBytes?: Buffer;
  fileName?: string;
  /** Signed-in user for an in-app upload. CLI keeps the accountant placeholder. */
  startedByUserId?: string;
};

export type SettlementImportResult = {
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
  report: SettlementImportReport | null;
  errorSummary: string | null;
};

export function settlementImportUsage(): string {
  return [
    "Usage: pnpm import:courier-statement -- --file <path> --courier <mnp|leopards|tcs|postex|trax> --account <account no> --statement-ref <ref> [--apply]",
    "Dry run is the default. It does not connect to a courier portal.",
    "Optional: --statement-date YYYY-MM-DD --period-from --period-to --invoice-no --courier-status",
    "         --net --gross-cod --charges --taxes --adjustments --ibft-fee <deduction> --adjustment <signed> --adjustment-note",
    "         --kind statement_detail --replace --received --source --snapshot --sheet <tab>",
    "A Leopards cheque .xls that is HTML is read directly. --sheet picks a workbook tab.",
  ].join("\n");
}

export function parseSettlementImportArgs(
  argv: string[],
): { ok: true; args: SettlementImportArgs } | { ok: false; error: string } {
  let filePath = "";
  let mode: ImportMode = "dry_run";
  let apply = false;
  let dryRun = false;
  let courier = "";
  let accountNo = "";
  let statementRef = "";
  let statementDate: string | null = null;
  let periodFrom: string | null = null;
  let periodTo: string | null = null;
  let invoiceNo: string | null = null;
  let courierStatus: string | null = null;
  let net: string | null = null;
  let grossCod: string | null = null;
  let charges: string | null = null;
  let taxes: string | null = null;
  let adjustments: string | null = null;
  let ibftFee: string | null = null;
  let adjustment: string | null = null;
  let adjustmentNote: string | null = null;
  let fileKind: SettlementFileKind = "statement_detail";
  let replace = false;
  let received = false;
  let sourceName: string | undefined;
  let snapshot: string | undefined;
  let sheetName: string | undefined;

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
    const take = (label: string) => {
      const value = next();
      if (!value) return { ok: false as const, error: `${label} needs a value.` };
      return { ok: true as const, value };
    };

    if (token === "--file" || token.startsWith("--file=")) {
      const value = take("--file");
      if (!value.ok) return value;
      filePath = value.value;
      continue;
    }
    if (token === "--courier" || token.startsWith("--courier=")) {
      const value = take("--courier");
      if (!value.ok) return value;
      courier = canonicalCourierCode(value.value.trim().toLowerCase());
      continue;
    }
    if (token === "--account" || token.startsWith("--account=")) {
      const value = take("--account");
      if (!value.ok) return value;
      accountNo = value.value.trim();
      continue;
    }
    if (token === "--statement-ref" || token.startsWith("--statement-ref=")) {
      const value = take("--statement-ref");
      if (!value.ok) return value;
      statementRef = value.value.trim();
      continue;
    }
    if (token === "--statement-date" || token.startsWith("--statement-date=")) {
      const value = take("--statement-date");
      if (!value.ok) return value;
      statementDate = value.value;
      continue;
    }
    if (token === "--period-from" || token.startsWith("--period-from=")) {
      const value = take("--period-from");
      if (!value.ok) return value;
      periodFrom = value.value;
      continue;
    }
    if (token === "--period-to" || token.startsWith("--period-to=")) {
      const value = take("--period-to");
      if (!value.ok) return value;
      periodTo = value.value;
      continue;
    }
    if (token === "--invoice-no" || token.startsWith("--invoice-no=")) {
      const value = take("--invoice-no");
      if (!value.ok) return value;
      invoiceNo = value.value.trim();
      continue;
    }
    if (token === "--courier-status" || token.startsWith("--courier-status=")) {
      const value = take("--courier-status");
      if (!value.ok) return value;
      courierStatus = value.value.trim();
      continue;
    }
    if (token === "--net" || token.startsWith("--net=")) {
      const value = take("--net");
      if (!value.ok) return value;
      net = value.value;
      continue;
    }
    if (token === "--gross-cod" || token.startsWith("--gross-cod=")) {
      const value = take("--gross-cod");
      if (!value.ok) return value;
      grossCod = value.value;
      continue;
    }
    if (token === "--charges" || token.startsWith("--charges=")) {
      const value = take("--charges");
      if (!value.ok) return value;
      charges = value.value;
      continue;
    }
    if (token === "--taxes" || token.startsWith("--taxes=")) {
      const value = take("--taxes");
      if (!value.ok) return value;
      taxes = value.value;
      continue;
    }
    if (token === "--adjustments" || token.startsWith("--adjustments=")) {
      const value = take("--adjustments");
      if (!value.ok) return value;
      adjustments = value.value;
      continue;
    }
    if (token === "--ibft-fee" || token.startsWith("--ibft-fee=")) {
      const value = take("--ibft-fee");
      if (!value.ok) return value;
      ibftFee = value.value;
      continue;
    }
    if (token === "--adjustment" || token.startsWith("--adjustment=")) {
      const value = take("--adjustment");
      if (!value.ok) return value;
      adjustment = value.value;
      continue;
    }
    if (token === "--adjustment-note" || token.startsWith("--adjustment-note=")) {
      const value = take("--adjustment-note");
      if (!value.ok) return value;
      adjustmentNote = value.value.trim();
      continue;
    }
    if (token === "--kind" || token.startsWith("--kind=")) {
      const value = take("--kind");
      if (!value.ok) return value;
      if (!isFileKind(value.value)) return { ok: false, error: "--kind is not a statement file kind." };
      fileKind = value.value;
      continue;
    }
    if (token === "--source" || token.startsWith("--source=")) {
      const value = take("--source");
      if (!value.ok) return value;
      sourceName = value.value;
      continue;
    }
    if (token === "--snapshot" || token.startsWith("--snapshot=")) {
      const value = take("--snapshot");
      if (!value.ok) return value;
      snapshot = value.value;
      continue;
    }
    if (token === "--sheet" || token.startsWith("--sheet=")) {
      const value = take("--sheet");
      if (!value.ok) return value;
      sheetName = value.value.trim();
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
    if (token === "--replace") {
      replace = true;
      continue;
    }
    if (token === "--received") {
      received = true;
      continue;
    }
    return { ok: false, error: `Unknown argument ${token}.` };
  }

  if (apply && dryRun) return { ok: false, error: "Pass either --apply or --dry-run." };
  if (!filePath) return { ok: false, error: "--file is required. Dry run is the default." };
  if (!isStatementFormat(courier)) {
    return { ok: false, error: "--courier must be mnp, leopards, tcs, postex, or trax." };
  }
  if (accountNo === "") return { ok: false, error: "--account is required." };
  if (statementRef === "" || statementRef.length > 80) {
    return { ok: false, error: "--statement-ref is required." };
  }
  if (replace && !apply) return { ok: false, error: "Replace writes rows. Pass --apply." };
  const dates = [statementDate, periodFrom, periodTo];
  if (dates.some((value) => value !== null && !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
    return { ok: false, error: "Dates are YYYY-MM-DD." };
  }
  const moneyError = validateMoney({ net, grossCod, charges, taxes, adjustments, ibftFee, adjustment });
  if (moneyError) return { ok: false, error: moneyError };
  if (apply) mode = "apply";

  let snapshotTakenAt: Date | undefined;
  if (snapshot) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(snapshot) ? new Date(`${snapshot}T00:00:00+05:00`) : new Date(snapshot);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "--snapshot needs a date (YYYY-MM-DD) or an ISO time." };
    snapshotTakenAt = parsed;
  }

  return {
    ok: true,
    args: {
      filePath,
      mode,
      courier,
      accountNo,
      statementRef,
      statementDate,
      periodFrom,
      periodTo,
      invoiceNo,
      courierStatus,
      net: net === null ? null : moneyText(net, true),
      grossCod: grossCod === null ? null : moneyText(grossCod, false),
      charges: charges === null ? null : moneyText(charges, false),
      taxes: taxes === null ? null : moneyText(taxes, false),
      adjustments: adjustments === null ? null : moneyText(adjustments, true),
      ibftFee: ibftFee === null ? null : moneyText(ibftFee, false),
      adjustment: adjustment === null ? null : moneyText(adjustment, true),
      adjustmentNote,
      fileKind,
      replace,
      received,
      sourceName,
      snapshotTakenAt,
      sheetName,
    },
  };
}

function moneyText(raw: string, signed: boolean): string {
  const trimmed = raw.trim().replace(/,/g, "");
  const negative = signed && trimmed.startsWith("-");
  const parsed = parseMoney(negative ? trimmed.slice(1) : trimmed);
  if (!parsed.ok) return "0.00";
  return negative ? `-${parsed.amount}` : parsed.amount;
}

function validateMoney(values: Record<string, string | null>): string | null {
  for (const [key, value] of Object.entries(values)) {
    if (value === null) continue;
    const signed = key === "net" || key === "adjustments" || key === "adjustment";
    const trimmed = value.trim().replace(/,/g, "");
    const negative = trimmed.startsWith("-");
    if (negative && !signed) return `--${key} cannot be negative.`;
    const parsed = parseMoney(negative ? trimmed.slice(1) : trimmed);
    if (!parsed.ok) return `--${key} is not a PKR amount.`;
  }
  return null;
}

export async function runSettlementImport(
  client: SqlClient,
  options: SettlementImportArgs & { manageTransaction?: boolean },
): Promise<SettlementImportResult> {
  let file: LoadedFile;
  try {
    file = await loadSettlementFile(options);
  } catch (error) {
    if (error instanceof ImportFileError) {
      return {
        runId: "",
        mode: options.mode ?? "dry_run",
        status: "failed",
        sourceName: options.sourceName ?? options.fileName ?? options.filePath,
        rowsRead: 0,
        rowsImported: 0,
        rowsUnchanged: 0,
        rowsChanged: 0,
        rowsToReview: 0,
        rowsError: 0,
        report: null,
        errorSummary: error.message,
      };
    }
    throw error;
  }

  const example = resolveExampleFlag(file.path, options.sourceName, undefined);
  const sourceName = settlementSourceName(options.courier, options.statementRef, options.sourceName, example);
  const snapshot = options.snapshotTakenAt ?? new Date();
  const mode = options.mode ?? "dry_run";
  const own = options.manageTransaction !== false;

  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, { ...options, file, example, sourceName, snapshot, mode });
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
      return await insertFailedRun(client, {
        file,
        sourceName,
        snapshot,
        mode,
        error,
        startedByUserId: options.startedByUserId,
      });
    } catch {
      throw error;
    }
  }
}

function settlementSourceName(
  courier: string,
  statementRef: string,
  requested: string | undefined,
  example: boolean,
): string {
  const base = requested?.trim() || `courier statement / ${courier} / ${statementRef}`;
  if (example && !base.startsWith("EXAMPLE:")) return `EXAMPLE: ${base}`;
  return base;
}

type LoadedFile = Awaited<ReturnType<typeof readLocalExport>>;

async function loadSettlementFile(options: SettlementImportArgs): Promise<LoadedFile> {
  if (options.fileBytes) {
    const fileName = (options.fileName ?? options.filePath).trim();
    if (fileName === "") {
      throw new ImportFileError("Pass a local .csv, .xlsx, or .xls file.");
    }
    const parsed = parseTabularBytes(fileName, options.fileBytes, { sheet: options.sheetName });
    return { path: fileName, ...parsed };
  }
  return readLocalExport(options.filePath, { sheet: options.sheetName });
}

async function runInside(
  client: SqlClient,
  input: SettlementImportArgs & {
    file: LoadedFile;
    example: boolean;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
  },
): Promise<SettlementImportResult> {
  const startedBy = await actorId(client, input.startedByUserId);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('courier_payments', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, startedBy],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const detected = detectStatementFormat(input.file.headers);
  if (detected && detected !== input.courier) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: `This file looks like ${detected}, not ${input.courier}.`,
    });
  }

  const account = await client.query<{ id: string; courier_id: string }>(
    `SELECT a.id::text AS id, a.courier_id::text AS courier_id
     FROM courier_accounts AS a
     JOIN couriers AS c ON c.id = a.courier_id
     WHERE a.account_no = $1 AND c.code = $2 AND a.is_active`,
    [input.accountNo, input.courier],
  );
  const accountRow = account.rows[0];
  if (!accountRow) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: `No active ${input.courier} account ${input.accountNo} is stored.`,
    });
  }

  const hashed = await client.query(
    `SELECT 1 FROM settlement_import_files WHERE file_sha256 = $1`,
    [input.file.sha256],
  );
  if ((hashed.rowCount ?? 0) > 0) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: "Yeh file pehle import ho chuki hai.",
    });
  }

  const sourceKey = fileSourceKey(input.accountNo, input.statementRef, input.fileKind);
  const existingFile = await client.query<{ settlement_id: string | null; status: string | null }>(
    `SELECT f.settlement_id::text AS settlement_id, st.status::text AS status
     FROM settlement_import_files AS f
     LEFT JOIN courier_settlements AS st ON st.id = f.settlement_id
     WHERE f.source_key = $1`,
    [sourceKey],
  );
  const existingStatement = await client.query<{ id: string; status: string }>(
    `SELECT id::text AS id, status::text AS status
     FROM courier_settlements
     WHERE courier_account_id = $1 AND statement_ref = $2`,
    [accountRow.id, input.statementRef],
  );
  const statement = existingStatement.rows[0] ?? null;
  const fileRow = existingFile.rows[0] ?? null;

  if (fileRow && !input.replace) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: "This statement file was already imported. Pass --replace while the statement is still imported.",
    });
  }
  if ((fileRow || statement) && input.replace && statement && statement.status !== "imported") {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: "Replace is only available while the statement is still imported.",
    });
  }
  if (statement && !input.replace && statement.status !== "imported") {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: "This statement is no longer imported, so lines cannot be added.",
    });
  }

  const codPaid = await loadCodPaid(client, accountRow.courier_id);
  if (input.replace && statement) {
    const own = await client.query<{ cn_norm: string }>(
      `SELECT cn_norm
       FROM settlement_lines
       WHERE settlement_id = $1
         AND line_type = 'cod_payment'
         AND cod_collected > 0
         AND NOT is_void`,
      [statement.id],
    );
    for (const row of own.rows) codPaid.delete(row.cn_norm);
  }

  const planned = planSettlementLines({
    headers: input.file.headers,
    rows: input.file.rows,
    format: input.courier,
    statementRef: input.statementRef,
    existingCodPaid: codPaid,
  });
  if (!planned.ok) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: input.file.rows.length,
      errorSummary: planned.error,
    });
  }

  if (planned.lines.length === 0) {
    return fail(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      rowsRead: 0,
      errorSummary: "The file has no CN lines.",
    });
  }

  const matches = await loadMatches(client, accountRow.courier_id, planned.lines);
  const lines = planned.lines.map((line) => {
    if (!line.cnNorm || line.outcome === "review") return line;
    return annotateMatch(line, matches.get(line.cnNorm) ?? { kind: "unmatched", reason: "no_shipment_for_cn" });
  });
  const report = buildReport(input, lines);

  if (input.mode === "apply") {
    if (input.received && !startedBy) {
      throw new Error("The accountant placeholder user is missing. Run migrations.");
    }
    const settlementId = await writeStatement(client, {
      input,
      accountId: accountRow.id,
      courierId: accountRow.courier_id,
      actorId: startedBy,
      statementId: statement?.id ?? null,
      sourceKey,
      sha256: input.file.sha256,
      lines,
    });
    await writeLines(client, {
      runId,
      sourceName: input.sourceName,
      settlementId,
      courierId: accountRow.courier_id,
      actorId: startedBy,
      lines,
      matches,
      example: input.example,
    });
    await writeAdjustments(client, settlementId, input);
    if (input.received) {
      await client.query(`SELECT mark_settlement_received($1::bigint, $2::bigint)`, [settlementId, startedBy]);
    }
  }

  return finish(client, {
    runId,
    mode: input.mode,
    sourceName: input.sourceName,
    status: "finished",
    report,
    errorSummary: null,
    rowsRead: lines.length,
  });
}

async function loadCodPaid(client: SqlClient, courierId: string): Promise<Set<string>> {
  const rows = await client.query<{ cn_norm: string }>(
    `SELECT cn_norm
     FROM settlement_lines
     WHERE canonical_courier_id(courier_id) = canonical_courier_id($1::bigint)
       AND line_type = 'cod_payment'
       AND cod_collected > 0
       AND NOT is_void`,
    [courierId],
  );
  return new Set(rows.rows.map((row) => row.cn_norm));
}

async function loadMatches(client: SqlClient, courierId: string, lines: PlannedLine[]): Promise<Map<string, CnMatch>> {
  const cns = [...new Set(lines.map((line) => line.cnNorm).filter((cn): cn is string => cn !== null))];
  const found = new Map<string, CnMatch>();
  if (cns.length === 0) return found;

  const shipments = await client.query<{ cn: string; id: string; cod_amount: string }>(
    `SELECT cn, id::text AS id, cod_amount::text AS cod_amount
     FROM shipments
     WHERE canonical_courier_id(courier_id) = canonical_courier_id($1::bigint) AND cn = ANY($2::text[])`,
    [courierId, cns],
  );
  const byCn = new Map<string, { id: string; cod: string }[]>();
  for (const row of shipments.rows) {
    const list = byCn.get(row.cn) ?? [];
    list.push({ id: row.id, cod: row.cod_amount });
    byCn.set(row.cn, list);
  }

  const pending = await client.query<{ order_no: string }>(
    `SELECT o.order_no
     FROM shipments AS s
     JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
     JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
     WHERE canonical_courier_id(s.courier_id) = canonical_courier_id($1::bigint) AND s.cn_pending`,
    [courierId],
  );
  const pendingOrders = new Set(pending.rows.map((row) => row.order_no.replace(/^#/, "")));

  const refs = [
    ...new Set(
      lines
        .map((line) => (line.cnNorm ? normalizeRefCn(line.orderRef) : null))
        .filter((cn): cn is string => cn !== null),
    ),
  ];
  const refHits = new Set<string>();
  if (refs.length > 0) {
    const reverse = await client.query<{ cn: string }>(
      `SELECT cn FROM shipments WHERE canonical_courier_id(courier_id) = canonical_courier_id($1::bigint) AND cn = ANY($2::text[])`,
      [courierId, refs],
    );
    for (const row of reverse.rows) refHits.add(row.cn);
  }

  for (const line of lines) {
    if (!line.cnNorm || found.has(line.cnNorm)) continue;
    const hits = byCn.get(line.cnNorm) ?? [];
    if (hits.length > 1) {
      found.set(line.cnNorm, { kind: "ambiguous" });
      continue;
    }
    if (hits.length === 1) {
      const hit = hits[0];
      if (hit) found.set(line.cnNorm, { kind: "matched", expectedCod: hit.cod });
      continue;
    }
    const orderKey = line.orderRef.replace(/^#/, "");
    if (orderKey !== "" && pendingOrders.has(orderKey)) {
      found.set(line.cnNorm, { kind: "unmatched", reason: "cn_pending_prepaid" });
      continue;
    }
    const refCn = normalizeRefCn(line.orderRef);
    if (refCn && refCn !== line.cnNorm && refHits.has(refCn)) {
      found.set(line.cnNorm, { kind: "unmatched", reason: "reverse_pickup" });
      continue;
    }
    found.set(line.cnNorm, { kind: "unmatched", reason: "no_shipment_for_cn" });
  }
  return found;
}

function normalizeRefCn(orderRef: string): string | null {
  const trimmed = orderRef.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  return normalizeSettlementCn(trimmed);
}

function buildReport(
  input: SettlementImportArgs,
  lines: PlannedLine[],
): SettlementImportReport {
  const checks = emptySettlementChecks();
  const reviewRows: SettlementReviewRow[] = [];
  let imported = 0;
  let flagged = 0;
  let review = 0;
  for (const line of lines) {
    if (line.outcome === "imported") imported += 1;
    else if (line.outcome === "imported_with_flag") flagged += 1;
    else review += 1;
    for (const code of line.issueCodes) {
      if (code === "unmatched_cn") checks.unmatched += 1;
      else if (code === "ambiguous_cn") checks.ambiguous += 1;
      else if (code === "cod_mismatch") checks.cod_mismatch += 1;
      else if (code === "duplicate_cod_paid") checks.duplicate_cod_paid += 1;
      else if (code === "duplicate_line_in_file") checks.duplicate_line_in_file += 1;
      else if (code === "amount_invalid") checks.amount_invalid += 1;
      else if (code === "cn_missing") checks.cn_missing += 1;
      else if (code === "cn_pending_prepaid") checks.cn_pending_prepaid += 1;
      else if (code === "reverse_pickup") checks.reverse_pickup += 1;
    }
    if (line.outcome !== "imported") {
      reviewRows.push({
        sheetRow: line.sheetRow,
        sourceKey: line.sourceKey,
        outcome: line.outcome,
        cn: line.cnNorm ?? line.cnRaw,
        lineType: line.lineType,
        issueCodes: line.issueCodes,
        detail: line.detail,
        cod: line.amounts.cod,
        net: line.amounts.net ?? lineNet(line.amounts),
      });
    }
  }

  const importedLines = lines.filter((line) => line.outcome !== "review");
  const sumAll = (rows: PlannedLine[], pick: (line: PlannedLine) => string) =>
    fromPaisa(rows.reduce((total, line) => total + toPaisa(pick(line)), 0));
  const codSource = sumAll(lines, (line) => line.amounts.cod);
  const codExpected = sumAll(importedLines, (line) => line.amounts.cod);
  const netOf = (line: PlannedLine) => line.amounts.net ?? lineNet(line.amounts);
  const netSource = input.net ?? sumAll(lines, netOf);
  const netExpected = input.net ?? sumAll(importedLines, netOf);
  const adjustmentSum = statementAdjustmentSum(input);

  return {
    area: "courier_payments",
    courier: input.courier,
    accountNo: input.accountNo,
    statementRef: input.statementRef,
    portalNote: input.received
      ? `${SETTLEMENT_PORTAL_NOTE} This run ${input.mode === "apply" ? "marks" : "would mark"} the statement received.`
      : SETTLEMENT_PORTAL_NOTE,
    outcomes: {
      imported,
      imported_with_flag: flagged,
      unchanged: 0,
      changed: 0,
      review,
      error: 0,
    },
    totals: {
      cod_pkr_source: codSource,
      cod_pkr_would_import: codExpected,
      net_pkr_source: netSource,
      net_pkr_would_import: netExpected,
      lines_source: lines.length,
      lines_would_import: importedLines.length,
      adjustments_pkr: adjustmentSum,
    },
    checks,
    reviewRows,
    source_summary: {
      statement_ref: input.statementRef,
      account_no: input.accountNo,
      courier_code: input.courier,
      rows_read: lines.length,
      statements: 1,
      expected_statements: 1,
      lines: lines.length,
      expected_lines: importedLines.length,
      net_pkr: netSource,
      expected_net_pkr: netExpected,
      cod_pkr: codSource,
      expected_cod_pkr: codExpected,
      line_gap: lines
        .filter((line) => line.outcome === "review")
        .map((line) => ({
          source_key: line.sourceKey,
          net_pkr: input.net ? "0.00" : (line.amounts.net ?? lineNet(line.amounts)),
          cod_pkr: line.amounts.cod,
        })),
    },
  };
}

function statementAdjustmentSum(input: SettlementImportArgs): string {
  if (input.adjustments) return input.adjustments;
  let paisa = 0;
  if (input.ibftFee && toPaisa(input.ibftFee) > 0) paisa -= toPaisa(input.ibftFee);
  if (input.adjustment) paisa += toPaisa(input.adjustment);
  return fromPaisa(paisa);
}

async function writeStatement(
  client: SqlClient,
  input: {
    input: SettlementImportArgs;
    accountId: string;
    courierId: string;
    actorId: string | null;
    statementId: string | null;
    sourceKey: string;
    sha256: string;
    lines: PlannedLine[];
  },
): Promise<string> {
  const imported = input.lines.filter((line) => line.outcome !== "review");
  const gross =
    input.input.grossCod ?? sumImported(imported, (line) => line.amounts.cod);
  const charges =
    input.input.charges ??
    fromPaisa(
      imported.reduce(
        (total, line) =>
          total + toPaisa(line.amounts.delivery) + toPaisa(line.amounts.fuel) + toPaisa(line.amounts.returnCharge),
        0,
      ),
    );
  const taxes =
    input.input.taxes ??
    fromPaisa(
      imported.reduce(
        (total, line) =>
          total +
          toPaisa(line.amounts.gst) +
          toPaisa(line.amounts.whtIncome) +
          toPaisa(line.amounts.whtSales) +
          toPaisa(line.amounts.codFee),
        0,
      ),
    );
  const adjustments = input.input.adjustments ?? statementAdjustmentSum(input.input);
  const net =
    input.input.net ??
    sumImported(imported, (line) => line.amounts.net ?? lineNet(line.amounts));
  const notes = resolveExampleFlag(input.input.filePath, input.input.sourceName, undefined) ? EXAMPLE_NOTE : null;

  let settlementId = input.statementId;
  if (settlementId) {
    await client.query(
      `UPDATE courier_settlements
       SET gross_cod_collected = $2,
           total_charges = $3,
           total_taxes = $4,
           total_adjustments = $5,
           net_payable = $6,
           statement_date = coalesce($7::date, statement_date),
           period_from = coalesce($8::date, period_from),
           period_to = coalesce($9::date, period_to),
           courier_invoice_no = coalesce($10, courier_invoice_no),
           courier_status_raw = coalesce($11, courier_status_raw),
           notes = coalesce(notes, $12)
       WHERE id = $1`,
      [
        settlementId,
        gross,
        charges,
        taxes,
        adjustments,
        net,
        input.input.statementDate,
        input.input.periodFrom,
        input.input.periodTo,
        input.input.invoiceNo,
        input.input.courierStatus,
        notes,
      ],
    );
  } else {
    const created = await client.query<{ id: string }>(
      `INSERT INTO courier_settlements (
         courier_id, courier_account_id, statement_ref, courier_invoice_no, statement_date,
         period_from, period_to, courier_status_raw, gross_cod_collected, total_charges,
         total_taxes, total_adjustments, net_payable, notes, created_by
       ) VALUES (
         $1, $2, $3, $4, $5::date, $6::date, $7::date, $8, $9, $10, $11, $12, $13, $14, $15
       )
       RETURNING id::text AS id`,
      [
        input.courierId,
        input.accountId,
        input.input.statementRef,
        input.input.invoiceNo,
        input.input.statementDate,
        input.input.periodFrom,
        input.input.periodTo,
        input.input.courierStatus,
        gross,
        charges,
        taxes,
        adjustments,
        net,
        notes,
        input.actorId,
      ],
    );
    settlementId = created.rows[0]?.id ?? null;
  }
  if (!settlementId) throw new Error("The statement row was not created.");

  if (input.input.replace) {
    await client.query(
      `UPDATE settlement_unmatched_queue AS q
       SET status = 'ignored',
           resolved_at = now(),
           resolved_by = $2,
           resolution_note = 'Replaced by a re-import.'
       FROM settlement_lines AS l
       WHERE q.settlement_line_id = l.id
         AND l.settlement_id = $1
         AND NOT l.is_void
         AND q.status = 'unmatched'`,
      [settlementId, input.actorId],
    );
    await client.query(
      `UPDATE settlement_lines
       SET is_void = true,
           source_key = source_key || ':voided:' || id::text
       WHERE settlement_id = $1 AND NOT is_void`,
      [settlementId],
    );
    await client.query(
      `UPDATE settlement_import_files
       SET source_key = source_key || ':replaced:' || id::text
       WHERE source_key = $1`,
      [input.sourceKey],
    );
  }

  const fileInserted = await client.query<{ id: string }>(
    `INSERT INTO settlement_import_files (
       settlement_id, courier_account_id, file_kind, file_name, file_sha256, source_key, row_count, imported_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id::text AS id`,
    [
      settlementId,
      input.accountId,
      input.input.fileKind,
      path.basename(input.input.filePath),
      input.sha256,
      input.sourceKey,
      input.lines.length,
      input.actorId,
    ],
  );
  const fileId = fileInserted.rows[0]?.id;
  if (!fileId) throw new Error("The statement file row was not created.");
  return settlementId;
}

async function writeLines(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    settlementId: string;
    courierId: string;
    actorId: string | null;
    lines: PlannedLine[];
    matches: Map<string, CnMatch>;
    example: boolean;
  },
): Promise<void> {
  const file = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM settlement_import_files
     WHERE settlement_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [input.settlementId],
  );
  const fileId = file.rows[0]?.id ?? null;

  for (const line of input.lines) {
    if (line.outcome === "review") {
      await client.query(
        `INSERT INTO import_review_items (
           import_run_id, area, issue_code, source_name, source_key, raw_values, detail
         ) VALUES ($1, 'courier_payments', $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (area, issue_code, source_name, source_key) DO NOTHING`,
        [
          input.runId,
          line.issueCodes[0] ?? "review",
          input.sourceName,
          line.sourceKey,
          JSON.stringify(line.cells),
          line.detail,
        ],
      );
      continue;
    }

    const match = line.cnNorm ? input.matches.get(line.cnNorm) : undefined;
    const matched = match?.kind === "matched";
    const ambiguous = match?.kind === "ambiguous";
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO settlement_lines (
         settlement_id, import_file_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw,
         line_type, courier_status_raw,
         cod_collected, delivery_charge, fuel_surcharge, gst, wht_income_tax, wht_sales_tax,
         cod_fee, return_charge, other_adjustment, net_amount,
         shipment_id, match_status, matched_by, matched_at, expected_cod, source_key
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9,
         $10, $11, $12, $13, $14, $15,
         $16, $17, $18, $19,
         $20, $21::settlement_match_status, $22,
         CASE WHEN $22::bigint IS NOT NULL THEN now() ELSE NULL END,
         $23, $24
       )
       RETURNING id::text AS id`,
      [
        input.settlementId,
        fileId,
        line.sheetRow,
        input.courierId,
        line.cnRaw,
        line.cnNorm,
        line.orderRef || null,
        line.lineType,
        line.statusRaw || null,
        line.amounts.cod,
        line.amounts.delivery,
        line.amounts.fuel,
        line.amounts.gst,
        line.amounts.whtIncome,
        line.amounts.whtSales,
        line.amounts.codFee,
        line.amounts.returnCharge,
        line.amounts.other,
        line.amounts.net,
        matched && match.kind === "matched" ? await shipmentId(client, input.courierId, line.cnNorm) : null,
        ambiguous ? "ambiguous" : matched ? "matched" : "unmatched",
        matched ? input.actorId : null,
        matched && match.kind === "matched" ? match.expectedCod : null,
        line.sourceKey,
      ],
    );
    const lineId = inserted.rows[0]?.id;
    if (!lineId) throw new Error("A statement line was not created.");
    if (!matched && line.cnNorm && line.issueCodes.some((code) => ISSUE_FOR_QUEUE.has(code))) {
      const reason = queueReason(line.issueCodes);
      await client.query(
        `INSERT INTO settlement_unmatched_queue (
           settlement_line_id, courier_id, cn_norm, order_ref_raw, reason, status
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          lineId,
          input.courierId,
          line.cnNorm,
          line.orderRef || null,
          reason,
          ambiguous ? "ambiguous" : "unmatched",
        ],
      );
    }
  }
}

function queueReason(codes: string[]): string {
  if (codes.includes("ambiguous_cn")) return "ambiguous_cn";
  if (codes.includes("cn_pending_prepaid")) return "cn_pending_prepaid";
  if (codes.includes("reverse_pickup")) return "reverse_pickup";
  return "no_shipment_for_cn";
}

async function shipmentId(client: SqlClient, courierId: string, cn: string | null): Promise<string | null> {
  if (!cn) return null;
  const rows = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM shipments
     WHERE canonical_courier_id(courier_id) = canonical_courier_id($1::bigint) AND cn = $2
     ORDER BY id
     LIMIT 1`,
    [courierId, cn],
  );
  return rows.rows[0]?.id ?? null;
}

async function writeAdjustments(client: SqlClient, settlementId: string, input: SettlementImportArgs): Promise<void> {
  const existing = await client.query<{ component: string }>(
    `SELECT component::text AS component FROM settlement_adjustments WHERE settlement_id = $1`,
    [settlementId],
  );
  const have = new Set(existing.rows.map((row) => row.component));
  if (input.ibftFee && toPaisa(input.ibftFee) > 0 && !have.has("ibft_fee")) {
    await client.query(
      `INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
       VALUES ($1, 'ibft_fee', $2, 'M&P IBFT fee')`,
      [settlementId, fromPaisa(-toPaisa(input.ibftFee))],
    );
  }
  if (
    !input.ibftFee &&
    !input.adjustment &&
    input.adjustments &&
    toPaisa(input.adjustments) !== 0 &&
    !have.has("other_adjustment")
  ) {
    await client.query(
      `INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
       VALUES ($1, 'other_adjustment', $2, $3)`,
      [settlementId, input.adjustments, input.adjustmentNote],
    );
  }
  if (input.adjustment && toPaisa(input.adjustment) !== 0 && !have.has("other_adjustment") && !have.has("insurance")) {
    const note = input.adjustmentNote;
    const component = note && /insurance/i.test(note) ? "insurance" : "other_adjustment";
    await client.query(
      `INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
       VALUES ($1, $2, $3, $4)`,
      [settlementId, component, input.adjustment, note],
    );
  }
}

async function actorId(client: SqlClient, startedByUserId?: string): Promise<string | null> {
  if (startedByUserId) {
    const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE id = $1::bigint", [
      startedByUserId,
    ]);
    return rows.rows[0]?.id ?? null;
  }
  const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [
    ACCOUNTANT_ACTOR_EMAIL,
  ]);
  return rows.rows[0]?.id ?? null;
}

async function finish(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    status: "finished" | "failed";
    report: SettlementImportReport | null;
    errorSummary: string | null;
    rowsRead: number;
  },
): Promise<SettlementImportResult> {
  const report = input.report;
  const rowsImported = (report?.outcomes.imported ?? 0) + (report?.outcomes.imported_with_flag ?? 0);
  const rowsToReview = (report?.outcomes.imported_with_flag ?? 0) + (report?.outcomes.review ?? 0);
  const rowsError = input.status === "failed" ? input.rowsRead : 0;
  await client.query(
    `UPDATE import_runs
     SET status = $2,
         rows_read = $3,
         rows_imported = $4,
         rows_unchanged = 0,
         rows_changed = 0,
         rows_to_review = $5,
         rows_error = $6,
         dry_run_report = $7::jsonb,
         error_summary = $8,
         finished_at = now()
     WHERE id = $1`,
    [
      input.runId,
      input.status,
      input.rowsRead,
      input.status === "failed" ? 0 : rowsImported,
      input.status === "failed" ? 0 : rowsToReview,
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
    rowsImported: input.status === "failed" ? 0 : rowsImported,
    rowsUnchanged: 0,
    rowsChanged: 0,
    rowsToReview: input.status === "failed" ? 0 : rowsToReview,
    rowsError,
    report,
    errorSummary: input.errorSummary,
  };
}

async function fail(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    rowsRead: number;
    errorSummary: string;
  },
): Promise<SettlementImportResult> {
  return finish(client, {
    ...input,
    status: "failed",
    report: null,
  });
}

async function insertFailedRun(
  client: SqlClient,
  input: {
    file: LoadedFile;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
    error: unknown;
    startedByUserId?: string;
  },
): Promise<SettlementImportResult> {
  const startedBy = await actorId(client, input.startedByUserId);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('courier_payments', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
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
