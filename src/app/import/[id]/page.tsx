import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { areaLabel, issueLabel, modeLabel, outcomeLabel, statusLabel } from "@/lib/import-format";
import { isSkuImportReport } from "@/lib/import-report";
import { getImportRun, type ImportRunDetail } from "@/lib/imports";
import { isOrderId } from "@/lib/order-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Import run" };

function statusClass(status: string): string {
  if (status === "finished") return "badge ok";
  if (status === "failed") return "badge warn";
  return "badge";
}

export default async function ImportRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let run: ImportRunDetail | null = null;
  let error: string | null = null;

  try {
    run = await getImportRun(id);
  } catch (err) {
    error = safeDbError(err);
  }

  if (!error && !run) notFound();

  const report = run && isSkuImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const importedLabel = run?.mode === "dry_run" ? "Would import" : "Imported";

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/import">Import runs</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">Import</p>
          <h1>
            Run {run?.id}{" "}
            <span className={statusClass(run?.status ?? "")}>{statusLabel(run?.status ?? "")}</span>
          </h1>
          <p className="lede">
            {run ? `${areaLabel(run.area)} · ${modeLabel(run.mode)} · ${run.source_name}` : "Import run"}
          </p>
        </div>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {run && isExampleText(run.source_name) ? (
        <p className="banner">
          <strong>Example data.</strong> This run read an EXAMPLE file. It is not the stock sheet.
          Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      {run?.error_summary ? <p className="error">{run.error_summary}</p> : null}

      {run ? (
        <section className="panel">
          <h2>Run</h2>
          <dl className="kv">
            <dt>Source file</dt>
            <dd>{run.source_file_id ?? "—"}</dd>
            <dt>File sha256</dt>
            <dd>
              <code>{run.source_sha256}</code>
            </dd>
            <dt>Snapshot</dt>
            <dd>{formatPktDateTime(run.snapshot_taken_at)}</dd>
            <dt>Started</dt>
            <dd>{formatPktDateTime(run.started_at)}</dd>
            <dt>Finished</dt>
            <dd>{run.finished_at ? formatPktDateTime(run.finished_at) : "—"}</dd>
          </dl>
        </section>
      ) : null}

      {run && report ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Rows read</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>Error</dt>
            <dd>{run.rows_error}</dd>
            <dt>Sheet cost</dt>
            <dd>{formatPkr(report.totals.cost_pkr_source)}</dd>
            <dt>Cost this run writes</dt>
            <dd>{formatPkr(report.totals.cost_pkr_would_import)}</dd>
            <dt>Sheet quantity</dt>
            <dd>
              {report.totals.quantity_pieces_source} pieces
              {report.totals.quantity_rows_blank > 0
                ? ` · ${report.totals.quantity_rows_blank} blank`
                : ""}
              {report.totals.quantity_rows_negative > 0
                ? ` · ${report.totals.quantity_rows_negative} negative`
                : ""}
              {report.totals.quantity_rows_not_numeric > 0
                ? ` · ${report.totals.quantity_rows_not_numeric} not a number`
                : ""}
            </dd>
          </dl>
          <p className="muted">{report.quantityNote}</p>
          <ul className="roles">
            <li>Blank or missing {report.checks.blank_or_missing}</li>
            <li>Bad format {report.checks.bad_format}</li>
            <li>Mixed colour {report.checks.mixed_colour_numbering}</li>
            <li>Cost missing {report.checks.cost_missing}</li>
            <li>Cost invalid {report.checks.cost_invalid}</li>
            <li>Duplicate in file {report.checks.duplicate_sku_in_file}</li>
            <li>Changed {report.checks.changed_since_last_import}</li>
            <li>Already in the database {report.checks.sku_already_exists}</li>
          </ul>
        </section>
      ) : null}

      <section>
        <div className="section-head">
          <h2>Review rows</h2>
          <p className="muted">{report ? `${report.reviewRows.length} listed` : "No report"}</p>
        </div>
        <p className="muted">
          A flagged row is imported and listed here. A review row is not imported as it is. Blank
          and bad SKU text also goes to the SKU review queue on the products screen when the run is
          apply.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sheet row</th>
                <th>Outcome</th>
                <th>Issue</th>
                <th>SKU text</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {!report || report.reviewRows.length === 0 ? (
                <tr>
                  <td colSpan={5}>No review rows on this run.</td>
                </tr>
              ) : (
                report.reviewRows.map((row) => (
                  <tr key={`${row.sheetRow}:${row.sourceKey}:${row.issueCodes.join(",")}`}>
                    <td>{row.sheetRow}</td>
                    <td>{outcomeLabel(row.outcome, run?.mode ?? "dry_run")}</td>
                    <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                    <td>
                      <code>{row.sku || "—"}</code>
                    </td>
                    <td>{row.detail ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
