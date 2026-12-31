import Link from "next/link";
import { notFound } from "next/navigation";
import { applyCourierStatement } from "@/app/payments/actions";
import { CsrfField } from "@/components/csrf-field";
import { getPool, safeDbError } from "@/lib/db";
import { formatPkr } from "@/lib/format";
import { getStatementPreview, type StatementPreviewRow } from "@/lib/statement-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Statement preview" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function StatementPreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  const query = await searchParams;
  const error = one(query.error);

  let preview: StatementPreviewRow | null = null;
  let loadError: string | null = null;
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    preview = await getStatementPreview(client, token);
  } catch (err) {
    loadError = safeDbError(err);
  } finally {
    client.release();
  }
  if (!loadError && !preview) notFound();

  const report = preview?.report ?? null;
  const matched =
    report === null
      ? 0
      : Math.max(0, report.totals.lines_would_import - report.checks.unmatched - report.checks.ambiguous);
  const canApply = Boolean(preview && !preview.error_summary && !preview.applied_at && report);

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/payments/upload">Upload a statement</Link>
      </p>
      <header>
        <p className="eyebrow">Payments</p>
        <h1>Dry-run preview</h1>
        <p className="lede">
          This is the file and the inputs that will be applied. Confirm uses this stored copy. A
          second click does not import it twice.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {preview?.error_summary ? <p className="error">{preview.error_summary}</p> : null}

      {preview ? (
        <section className="panel">
          <p>
            {preview.inputs.courier} · {preview.inputs.accountNo} · {preview.inputs.statementRef}
          </p>
          <p className="muted">
            {preview.file_name} · sha256 {preview.file_sha256.slice(0, 12)}…
          </p>
          {preview.applied_at && preview.settlement_id ? (
            <p>
              Already applied. <Link href={`/payments/${preview.settlement_id}`}>Open the statement</Link>
            </p>
          ) : null}
        </section>
      ) : null}

      {report ? (
        <section className="panel">
          <h2>Totals</h2>
          <ul className="roles">
            <li>COD on the file {formatPkr(report.totals.cod_pkr_source)}</li>
            <li>COD this run would write {formatPkr(report.totals.cod_pkr_would_import)}</li>
            <li>Net {formatPkr(report.totals.net_pkr_would_import)}</li>
            <li>Lines this run would write {report.totals.lines_would_import}</li>
            <li>Matched {matched}</li>
            <li>Unmatched {report.checks.unmatched}</li>
            <li>COD mismatch {report.checks.cod_mismatch}</li>
            <li>Duplicate COD {report.checks.duplicate_cod_paid}</li>
          </ul>
          {report.reviewRows.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Row</th>
                    <th>CN</th>
                    <th>Issue</th>
                    <th>COD</th>
                  </tr>
                </thead>
                <tbody>
                  {report.reviewRows.map((row) => (
                    <tr key={`${row.sheetRow}-${row.sourceKey}`}>
                      <td>{row.sheetRow}</td>
                      <td>{row.cn ?? "—"}</td>
                      <td>{row.detail ?? row.issueCodes.join(", ")}</td>
                      <td>{formatPkr(row.cod)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">No review rows.</p>
          )}
        </section>
      ) : null}

      {canApply ? (
        <form action={applyCourierStatement}>
          <CsrfField />
          <input type="hidden" name="token" value={token} />
          <button type="submit">Confirm and apply</button>
        </form>
      ) : null}
    </div>
  );
}
