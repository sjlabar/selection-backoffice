import { ACCOUNTANT_ACTOR_EMAIL } from "@/lib/actors";
import type { ImportMode } from "@/lib/import-report";
import {
  IMPORT_LOCK_KEY,
  contentSha256,
  errorText,
  resolveExampleFlag,
  type SqlClient,
} from "@/lib/import-run";
import { parseMoney } from "@/lib/import-skus";
import { parseSheetDate } from "@/lib/import-parties";
import { ImportFileError, readLocalExport, type SheetRow } from "@/lib/spreadsheet";

export type ExpenseImportCliArgs = {
  filePath: string;
  mode: ImportMode;
  sourceName?: string;
  sheetName?: string;
};

export type PlannedExpense = {
  sourceKey: string;
  contentSha256: string;
  sheetRow: number;
  expenseDate: string;
  categoryName: string;
  amount: string;
  vendorName: string;
  description: string;
  paidFrom: string | null;
  legacyEntryId: string;
  outcome: "imported" | "imported_with_flag" | "review" | "unchanged" | "changed";
  issueCodes: string[];
  detail: string | null;
};

const HEADER_ALIAS: Record<string, string> = {
  date: "expense_date",
  expense_date: "expense_date",
  category: "category",
  expense_category: "category",
  amount: "amount",
  amount_pkr: "amount",
  vendor: "vendor",
  vendor_name: "vendor",
  description: "description",
  notes: "description",
  payment_method: "paid_from",
  paid_from: "paid_from",
  account: "paid_from",
  entry_id: "entry_id",
  expense_no: "entry_id",
  id: "entry_id",
};

export function expenseImportUsage(): string {
  return [
    "Usage: pnpm import:expenses -- --file <local.csv-or-xlsx> [--apply] [--source name] [--sheet tab]",
    "Dry run is the default. It does not write expenses.",
    "The file is a local Expenses-tab export. It does not open Google Sheets.",
    "Source key is sheet_expenses:<row>. A second run of the same row does not duplicate.",
    "Legacy Meta Ads rows do not create a SadaPay tax row. The PKR 1 test row goes to review.",
    "A blank Payment Method or Paid From is imported with a flag.",
  ].join("\n");
}

export function parseExpenseImportArgs(
  argv: string[],
): { ok: true; args: ExpenseImportCliArgs } | { ok: false; error: string } {
  let filePath = "";
  let mode: ImportMode = "dry_run";
  let sourceName: string | undefined;
  let sheetName: string | undefined;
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
    if (token === "--sheet" || token.startsWith("--sheet=")) {
      const value = next();
      if (!value) return { ok: false, error: "--sheet needs a tab name." };
      sheetName = value;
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
  return { ok: true, args: { filePath, mode, sourceName, sheetName } };
}

function expenseHeaderKey(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .replace(/_pkr$/, "")
    .replace(/_rs$/, "");
}

export function mapExpenseHeaders(headers: string[]): { ok: true; keys: string[] } | { ok: false; error: string } {
  const keys = headers.map((header) => HEADER_ALIAS[expenseHeaderKey(header)] ?? "");
  if (!keys.includes("expense_date") || !keys.includes("category") || !keys.includes("amount")) {
    return { ok: false, error: "The file needs Date, Category, and Amount columns." };
  }
  return { ok: true, keys };
}

function cellsFrom(row: SheetRow, headers: string[], keys: string[]): Record<string, string> {
  const cells: Record<string, string> = {};
  keys.forEach((key, index) => {
    if (!key) return;
    const header = headers[index] ?? "";
    cells[key] = row.cells[header] ?? "";
  });
  return cells;
}

export function mapPaidFrom(raw: string): string | null {
  const token = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (token === "") return null;
  if (token === "cash") return "CASH";
  if (token === "bank") return "BANK";
  if (token === "sadapay") return "SADAPAY";
  if (token === "jazzcash") return "JAZZCASH";
  if (token === "easypaisa") return "EASYPAISA";
  return raw.trim().toUpperCase();
}

export function planExpenseSheet(
  rows: { sheetRow: number; cells: Record<string, string> }[],
  existing: { links: Map<string, string>; storedKeys: Set<string> },
): PlannedExpense[] {
  return rows.map((row) => planExpense(row, existing));
}

function planExpense(
  row: { sheetRow: number; cells: Record<string, string> },
  existing: { links: Map<string, string>; storedKeys: Set<string> },
): PlannedExpense {
  const cells = row.cells;
  const hash = contentSha256(cells);
  const sourceKey = `sheet_expenses:${row.sheetRow}`;
  const expenseDate = parseSheetDate(cells.expense_date ?? "") ?? "";
  const categoryName = (cells.category ?? "").trim();
  const amountParsed = parseMoney(cells.amount ?? "");
  const paidRaw = (cells.paid_from ?? "").trim();
  const paidFrom = mapPaidFrom(paidRaw);
  const issueCodes: string[] = [];
  let outcome: PlannedExpense["outcome"] = "imported";
  let detail: string | null = null;

  if (!expenseDate) {
    outcome = "review";
    issueCodes.push("date_invalid");
    detail = "The expense date is not a date. This row was not imported.";
  } else if (!categoryName) {
    outcome = "review";
    issueCodes.push("category_missing");
    detail = "The category is blank. This row was not imported.";
  } else if (!amountParsed.ok) {
    outcome = "review";
    issueCodes.push("amount_invalid");
    detail = "The amount is not a PKR figure. This row was not imported.";
  } else if (amountParsed.amount === "1.00") {
    outcome = "review";
    issueCodes.push("test_row");
    detail = "This PKR 1 row is a test entry. It was not imported.";
  } else if (paidRaw === "") {
    outcome = "imported_with_flag";
    issueCodes.push("paid_from_blank");
    detail = "Payment Method / Paid From is blank. The expense is imported with no paid-from account.";
  }

  const previous = existing.links.get(sourceKey);
  if (previous) {
    if (previous === hash) outcome = "unchanged";
    else {
      outcome = "changed";
      issueCodes.push("changed_since_last_import");
      detail = "This source key was imported before with different cell values. The stored expense was left as it is.";
    }
  } else if (existing.storedKeys.has(sourceKey) && outcome !== "review") {
    outcome = "unchanged";
  }

  return {
    sourceKey,
    contentSha256: hash,
    sheetRow: row.sheetRow,
    expenseDate,
    categoryName,
    amount: amountParsed.ok ? amountParsed.amount : "0.00",
    vendorName: (cells.vendor ?? "").trim(),
    description: (cells.description ?? "").trim(),
    paidFrom,
    legacyEntryId: (cells.entry_id ?? "").trim(),
    outcome,
    issueCodes,
    detail,
  };
}

export type ExpenseImportResult = {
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
  errorSummary: string | null;
};

export async function runExpenseImport(
  client: SqlClient,
  options: ExpenseImportCliArgs & { manageTransaction?: boolean; example?: boolean },
): Promise<ExpenseImportResult> {
  let file: Awaited<ReturnType<typeof readLocalExport>>;
  try {
    file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  } catch (error) {
    if (error instanceof ImportFileError) {
      return {
        runId: "",
        mode: options.mode,
        status: "failed",
        sourceName: options.sourceName ?? options.filePath,
        rowsRead: 0,
        rowsImported: 0,
        rowsUnchanged: 0,
        rowsChanged: 0,
        rowsToReview: 0,
        rowsError: 1,
        errorSummary: error.message,
      };
    }
    throw error;
  }

  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const base = options.sourceName?.trim() || "master sheet / Expenses";
  const sourceName = example && !base.startsWith("EXAMPLE:") ? `EXAMPLE: ${base}` : base;
  const mode = options.mode;
  const own = options.manageTransaction !== false;
  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, { file, example, sourceName, mode });
    if (own) await client.query("COMMIT");
    return result;
  } catch (error) {
    if (own) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The original error is the one to report.
      }
    }
    throw error instanceof Error ? error : new Error(errorText(error));
  }
}

async function runInside(
  client: SqlClient,
  input: {
    file: Awaited<ReturnType<typeof readLocalExport>>;
    example: boolean;
    sourceName: string;
    mode: ImportMode;
  },
): Promise<ExpenseImportResult> {
  const actor = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('expenses', $1, $2, $3, now(), $4, 'running', $5)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.mode, actor],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const mapped = mapExpenseHeaders(input.file.headers);
  if (!mapped.ok) {
    await client.query(
      `UPDATE import_runs SET status = 'failed', rows_error = 1, error_summary = $2, finished_at = now() WHERE id = $1`,
      [runId, mapped.error],
    );
    return {
      runId,
      mode: input.mode,
      status: "failed",
      sourceName: input.sourceName,
      rowsRead: 0,
      rowsImported: 0,
      rowsUnchanged: 0,
      rowsChanged: 0,
      rowsToReview: 0,
      rowsError: 1,
      errorSummary: mapped.error,
    };
  }

  const cellRows = input.file.rows.map((row) => ({
    sheetRow: row.sheetRow,
    cells: cellsFrom(row, input.file.headers, mapped.keys),
  }));
  const links = await loadLinks(client, input.sourceName);
  const storedKeys = await loadStoredKeys(client);
  const plan = planExpenseSheet(cellRows, { links, storedKeys });
  await validateCategories(client, plan);

  if (input.mode === "apply") {
    await applyPlan(client, { runId, sourceName: input.sourceName, actor, plan });
  }

  const counts = countPlan(plan);
  await client.query(
    `UPDATE import_runs
     SET status = 'finished', rows_read = $2, rows_imported = $3, rows_unchanged = $4,
         rows_changed = $5, rows_to_review = $6, rows_error = 0,
         dry_run_report = $7::jsonb, finished_at = now()
     WHERE id = $1`,
    [
      runId,
      counts.read,
      counts.imported,
      counts.unchanged,
      counts.changed,
      counts.review,
      JSON.stringify({ example: input.example, counts, rows: plan }),
    ],
  );
  return {
    runId,
    mode: input.mode,
    status: "finished",
    sourceName: input.sourceName,
    rowsRead: counts.read,
    rowsImported: counts.imported,
    rowsUnchanged: counts.unchanged,
    rowsChanged: counts.changed,
    rowsToReview: counts.review,
    rowsError: 0,
    errorSummary: null,
  };
}

function countPlan(plan: PlannedExpense[]) {
  return {
    read: plan.length,
    imported: plan.filter((row) => row.outcome === "imported" || row.outcome === "imported_with_flag").length,
    unchanged: plan.filter((row) => row.outcome === "unchanged").length,
    changed: plan.filter((row) => row.outcome === "changed").length,
    review: plan.filter(
      (row) =>
        row.outcome === "review" ||
        row.outcome === "changed" ||
        row.outcome === "imported_with_flag",
    ).length,
  };
}

async function validateCategories(client: SqlClient, plan: PlannedExpense[]): Promise<void> {
  for (const row of plan) {
    if (row.outcome !== "imported" && row.outcome !== "imported_with_flag") continue;
    const found = await client.query<{ id: string }>(
      `SELECT c.id::text AS id
       FROM expense_categories AS c
       WHERE c.name = $1
       UNION
       SELECT a.category_id::text
       FROM expense_category_aliases AS a
       WHERE a.alias_name = $1
       LIMIT 1`,
      [row.categoryName],
    );
    if (!found.rows[0]?.id) {
      row.outcome = "review";
      row.issueCodes = [...row.issueCodes, "category_unknown"];
      row.detail = `Category ${row.categoryName} is not in the expense list or the aliases. This row was not imported.`;
    }
    if (row.paidFrom) {
      const account = await client.query(`SELECT 1 FROM money_accounts WHERE code = $1 AND is_active`, [row.paidFrom]);
      if ((account.rowCount ?? 0) === 0) {
        row.outcome = "review";
        row.issueCodes = [...row.issueCodes, "account_unknown"];
        row.detail = `Paid From ${row.paidFrom} is not a money account. This row was not imported.`;
      }
    }
  }
}

async function applyPlan(
  client: SqlClient,
  input: { runId: string; sourceName: string; actor: string | null; plan: PlannedExpense[] },
): Promise<void> {
  for (const row of input.plan) {
    if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
      const saved = await client.query<{ id: string }>(
        `SELECT import_sheet_expense_row($1, $2::date, $3, $4::numeric, $5, $6, $7, $8::bigint, $9)::text AS id`,
        [
          row.sheetRow,
          row.expenseDate,
          row.categoryName,
          row.amount,
          row.vendorName || null,
          row.description || null,
          row.legacyEntryId || null,
          input.actor,
          row.paidFrom,
        ],
      );
      const id = saved.rows[0]?.id;
      if (id) {
        await client.query(
          `INSERT INTO import_row_links (import_run_id, source_name, source_key, target_table, target_id, content_sha256)
           VALUES ($1, $2, $3, 'expenses', $4, $5)
           ON CONFLICT (source_name, source_key, target_table) DO NOTHING`,
          [input.runId, input.sourceName, row.sourceKey, id, row.contentSha256],
        );
      }
    }
  }
  await recordReviews(client, input);
}

async function recordReviews(
  client: SqlClient,
  input: { runId: string; sourceName: string; plan: PlannedExpense[] },
): Promise<void> {
  for (const row of input.plan) {
    if (row.outcome === "imported" || row.outcome === "unchanged") continue;
    await client.query(
      `INSERT INTO import_review_items (
         import_run_id, area, issue_code, source_name, source_key, raw_values, detail
       ) VALUES ($1, 'expenses', $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
         SET raw_values = EXCLUDED.raw_values, detail = EXCLUDED.detail, import_run_id = EXCLUDED.import_run_id
         WHERE import_review_items.status = 'open'`,
      [
        input.runId,
        row.issueCodes[0] ?? (row.outcome === "changed" ? "changed_since_last_import" : "expense_row"),
        input.sourceName,
        row.sourceKey,
        JSON.stringify(row),
        row.detail,
      ],
    );
  }
}

async function loadLinks(client: SqlClient, sourceName: string): Promise<Map<string, string>> {
  const rows = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT source_key, content_sha256 FROM import_row_links WHERE source_name = $1`,
    [sourceName],
  );
  return new Map(rows.rows.map((row) => [row.source_key, row.content_sha256]));
}

async function loadStoredKeys(client: SqlClient): Promise<Set<string>> {
  const rows = await client.query<{ source_key: string }>(
    `SELECT source_key FROM expenses WHERE source = 'sheet_import' AND source_key IS NOT NULL AND status <> 'voided'`,
  );
  return new Set(rows.rows.map((row) => row.source_key));
}

async function actorId(client: SqlClient): Promise<string | null> {
  const rows = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [
    ACCOUNTANT_ACTOR_EMAIL,
  ]);
  return rows.rows[0]?.id ?? null;
}
