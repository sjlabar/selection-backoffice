import { query } from "@/lib/db";
import type { SkuImportReport } from "@/lib/import-report";

export type ImportRunListRow = {
  id: string;
  area: string;
  source_name: string;
  mode: string;
  status: string;
  rows_read: number;
  rows_imported: number;
  rows_unchanged: number;
  rows_changed: number;
  rows_to_review: number;
  rows_error: number;
  error_summary: string | null;
  started_at: Date;
  finished_at: Date | null;
};

export type ImportRunDetail = ImportRunListRow & {
  source_file_id: string | null;
  source_sha256: string;
  snapshot_taken_at: Date;
  dry_run_report: SkuImportReport | null;
};

const LIST_COLUMNS = `
  id::text AS id,
  area::text AS area,
  source_name,
  mode::text AS mode,
  status::text AS status,
  rows_read,
  rows_imported,
  rows_unchanged,
  rows_changed,
  rows_to_review,
  rows_error,
  error_summary,
  started_at,
  finished_at
`;

export function listImportRuns(): Promise<ImportRunListRow[]> {
  return query<ImportRunListRow>(`
    SELECT ${LIST_COLUMNS}
    FROM import_runs
    ORDER BY started_at DESC, id DESC
    LIMIT 100
  `);
}

export async function getImportRun(id: string): Promise<ImportRunDetail | null> {
  const rows = await query<ImportRunDetail>(`
    SELECT ${LIST_COLUMNS},
      source_file_id,
      source_sha256,
      snapshot_taken_at,
      dry_run_report
    FROM import_runs
    WHERE id = $1
  `, [id]);
  return rows[0] ?? null;
}
