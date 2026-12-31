import { createHash, randomBytes } from "node:crypto";
import { canonicalCourierCode } from "@/lib/courier-sheet";
import {
  runSettlementImport,
  type SettlementImportArgs,
  type SettlementImportResult,
} from "@/lib/import-settlements";
import { parseMoney } from "@/lib/import-skus";
import type { SqlClient } from "@/lib/import-run";
import { isFileKind, isStatementFormat, type SettlementFileKind, type StatementFormat } from "@/lib/settlement-sheet";

export const STATEMENT_UPLOAD_MAX_BYTES = 8_000_000;

export class StatementUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementUploadError";
  }
}

export type StatementUploadInputs = {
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
  sheetName: string | null;
};

export type StatementPreviewRow = {
  id: string;
  token: string;
  file_name: string;
  file_sha256: string;
  inputs: StatementUploadInputs;
  report: SettlementImportResult["report"];
  error_summary: string | null;
  created_by: string;
  applied_at: Date | null;
  settlement_id: string | null;
};

export type CourierAccountOption = {
  courier: string;
  courier_name: string;
  account_no: string;
  account_name: string | null;
};

function blankToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function optionalDate(value: string, label: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) throw new StatementUploadError(`${label} is YYYY-MM-DD.`);
  return trimmed;
}

function optionalMoney(value: string, label: string, signed: boolean): string | null {
  const trimmed = value.trim().replace(/,/g, "");
  if (trimmed === "") return null;
  const negative = trimmed.startsWith("-");
  if (negative && !signed) throw new StatementUploadError(`${label} cannot be negative.`);
  const parsed = parseMoney(negative ? trimmed.slice(1) : trimmed);
  if (!parsed.ok) throw new StatementUploadError(`${label} is not a PKR amount.`);
  return negative ? `-${parsed.amount}` : parsed.amount;
}

export function parseStatementUploadFields(fields: Record<string, string>): StatementUploadInputs {
  const courier = canonicalCourierCode(fields.courier?.trim().toLowerCase() ?? "");
  if (!isStatementFormat(courier)) {
    throw new StatementUploadError("Pick M&P, Leopards, TCS, PostEx, or Trax.");
  }
  const accountNo = fields.account?.trim() ?? "";
  if (accountNo === "") throw new StatementUploadError("Pick the courier account.");
  const statementRef = fields.statement_ref?.trim() ?? "";
  if (statementRef === "" || statementRef.length > 80) {
    throw new StatementUploadError("Enter the statement reference.");
  }
  const kindRaw = fields.file_kind?.trim() || "statement_detail";
  if (!isFileKind(kindRaw)) throw new StatementUploadError("The file kind is not one this importer uses.");

  return {
    courier,
    accountNo,
    statementRef,
    statementDate: optionalDate(fields.statement_date ?? "", "Statement date"),
    periodFrom: optionalDate(fields.period_from ?? "", "Period from"),
    periodTo: optionalDate(fields.period_to ?? "", "Period to"),
    invoiceNo: blankToNull(fields.invoice_no ?? ""),
    courierStatus: blankToNull(fields.courier_status ?? ""),
    net: optionalMoney(fields.net ?? "", "Printed net", true),
    grossCod: optionalMoney(fields.gross_cod ?? "", "Gross COD", false),
    charges: optionalMoney(fields.charges ?? "", "Charges", false),
    taxes: optionalMoney(fields.taxes ?? "", "Taxes", false),
    adjustments: optionalMoney(fields.adjustments ?? "", "Adjustments", true),
    ibftFee: optionalMoney(fields.ibft_fee ?? "", "IBFT fee", false),
    adjustment: optionalMoney(fields.adjustment ?? "", "Adjustment", true),
    adjustmentNote: blankToNull(fields.adjustment_note ?? ""),
    fileKind: kindRaw,
    replace: fields.replace === "1" || fields.replace === "on",
    received: fields.received === "1" || fields.received === "on",
    sheetName: blankToNull(fields.sheet ?? ""),
  };
}

export function assertUploadFile(fileName: string, bytes: Buffer): void {
  const lower = fileName.trim().toLowerCase();
  if (!lower.endsWith(".csv") && !lower.endsWith(".xlsx") && !lower.endsWith(".xls")) {
    throw new StatementUploadError("Choose a CSV, XLSX, or Leopards HTML .xls file.");
  }
  if (bytes.length === 0) throw new StatementUploadError("The file is empty.");
  if (bytes.length > STATEMENT_UPLOAD_MAX_BYTES) {
    throw new StatementUploadError("The file is larger than 8 MB.");
  }
}

function importArgs(
  inputs: StatementUploadInputs,
  fileName: string,
  bytes: Buffer,
  mode: "dry_run" | "apply",
  startedByUserId: string,
): SettlementImportArgs {
  return {
    filePath: fileName,
    fileName,
    fileBytes: bytes,
    mode,
    courier: inputs.courier,
    accountNo: inputs.accountNo,
    statementRef: inputs.statementRef,
    statementDate: inputs.statementDate,
    periodFrom: inputs.periodFrom,
    periodTo: inputs.periodTo,
    invoiceNo: inputs.invoiceNo,
    courierStatus: inputs.courierStatus,
    net: inputs.net,
    grossCod: inputs.grossCod,
    charges: inputs.charges,
    taxes: inputs.taxes,
    adjustments: inputs.adjustments,
    ibftFee: inputs.ibftFee,
    adjustment: inputs.adjustment,
    adjustmentNote: inputs.adjustmentNote,
    fileKind: inputs.fileKind,
    replace: inputs.replace,
    received: inputs.received,
    sheetName: inputs.sheetName ?? undefined,
    startedByUserId,
  };
}

function withManage(
  args: SettlementImportArgs,
  manageTransaction: boolean,
): SettlementImportArgs & { manageTransaction: boolean } {
  return { ...args, manageTransaction };
}

export async function listCourierAccountOptions(client: SqlClient): Promise<CourierAccountOption[]> {
  const rows = await client.query<CourierAccountOption>(
    `SELECT c.code AS courier, c.name AS courier_name, a.account_no, a.account_name
     FROM courier_accounts AS a
     JOIN couriers AS c ON c.id = a.courier_id
     WHERE a.is_active AND c.code <> 'sonic'
     ORDER BY c.name, a.account_no`,
  );
  return rows.rows;
}

export async function previewStatementUpload(
  client: SqlClient,
  input: {
    actorId: string;
    fileName: string;
    bytes: Buffer;
    fields: Record<string, string>;
    manageTransaction?: boolean;
  },
): Promise<{ token: string }> {
  assertUploadFile(input.fileName, input.bytes);
  const inputs = parseStatementUploadFields(input.fields);
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const token = randomBytes(16).toString("hex");

  const dry = await runSettlementImport(
    client,
    withManage(
      importArgs(inputs, input.fileName, input.bytes, "dry_run", input.actorId),
      input.manageTransaction !== false,
    ),
  );

  await client.query(
    `INSERT INTO settlement_upload_previews (
       token, file_name, file_bytes, file_sha256, inputs, report, error_summary, dry_run_id, created_by
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::bigint, $9::bigint)`,
    [
      token,
      input.fileName,
      input.bytes,
      sha256,
      JSON.stringify(inputs),
      dry.report ? JSON.stringify(dry.report) : null,
      dry.errorSummary,
      dry.runId === "" ? null : dry.runId,
      input.actorId,
    ],
  );
  return { token };
}

export async function getStatementPreview(client: SqlClient, token: string): Promise<StatementPreviewRow | null> {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const rows = await client.query<{
    id: string;
    token: string;
    file_name: string;
    file_sha256: string;
    inputs: StatementUploadInputs;
    report: SettlementImportResult["report"];
    error_summary: string | null;
    created_by: string;
    applied_at: Date | null;
    settlement_id: string | null;
  }>(
    `SELECT id::text AS id, token, file_name, file_sha256, inputs, report, error_summary,
            created_by::text AS created_by, applied_at, settlement_id::text AS settlement_id
     FROM settlement_upload_previews
     WHERE token = $1`,
    [token],
  );
  return rows.rows[0] ?? null;
}

export async function applyStatementPreview(
  client: SqlClient,
  input: { token: string; actorId: string; manageTransaction?: boolean },
): Promise<{ settlementId: string; alreadyApplied: boolean }> {
  const preview = await getStatementPreview(client, input.token);
  if (!preview) throw new StatementUploadError("That preview was not found. Upload the file again.");
  if (preview.applied_at && preview.settlement_id) {
    return { settlementId: preview.settlement_id, alreadyApplied: true };
  }
  if (preview.error_summary) {
    throw new StatementUploadError(preview.error_summary);
  }

  const own = input.manageTransaction !== false;
  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const locked = await client.query<{
      file_name: string;
      file_bytes: Buffer;
      file_sha256: string;
      inputs: StatementUploadInputs;
      applied_at: Date | null;
      settlement_id: string | null;
    }>(
      `SELECT file_name, file_bytes, file_sha256, inputs, applied_at, settlement_id::text AS settlement_id
       FROM settlement_upload_previews
       WHERE token = $1
       FOR UPDATE`,
      [input.token],
    );
    const row = locked.rows[0];
    if (!row) throw new StatementUploadError("That preview was not found. Upload the file again.");
    if (row.applied_at && row.settlement_id) {
      if (own) await client.query("COMMIT");
      return { settlementId: row.settlement_id, alreadyApplied: true };
    }

    const bytes = Buffer.isBuffer(row.file_bytes) ? row.file_bytes : Buffer.from(row.file_bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== row.file_sha256) {
      throw new StatementUploadError("The stored file no longer matches the preview.");
    }

    await client.query(`UPDATE settlement_upload_previews SET apply_started_at = now() WHERE token = $1`, [input.token]);
    const applied = await runSettlementImport(
      client,
      withManage(importArgs(row.inputs, row.file_name, bytes, "apply", input.actorId), false),
    );
    if (applied.status !== "finished") {
      throw new StatementUploadError(applied.errorSummary ?? "The statement was not applied.");
    }
    const found = await client.query<{ id: string }>(
      `SELECT st.id::text AS id
       FROM courier_settlements AS st
       JOIN courier_accounts AS a ON a.id = st.courier_account_id
       JOIN couriers AS c ON c.id = a.courier_id
       WHERE a.account_no = $1 AND c.code = $2 AND st.statement_ref = $3`,
      [row.inputs.accountNo, row.inputs.courier, row.inputs.statementRef],
    );
    const settlementId = found.rows[0]?.id;
    if (!settlementId) throw new StatementUploadError("The statement was applied but could not be opened.");
    await client.query(
      `UPDATE settlement_upload_previews
       SET applied_at = now(), apply_run_id = $2::bigint, settlement_id = $3::bigint
       WHERE token = $1`,
      [input.token, applied.runId === "" ? null : applied.runId, settlementId],
    );
    if (own) await client.query("COMMIT");
    return { settlementId, alreadyApplied: false };
  } catch (error) {
    if (own) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The original error is the one to report.
      }
    }
    throw error;
  }
}

export function statementUploadError(err: unknown): string {
  if (err instanceof StatementUploadError) return err.message;
  if (err instanceof Error && err.message) return err.message.split("\n")[0] ?? "Could not upload the statement.";
  return "Could not upload the statement.";
}
