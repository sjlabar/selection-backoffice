import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { areaLabel, modeLabel, statusLabel } from "@/lib/import-format";
import { listImportRuns, type ImportRunListRow } from "@/lib/imports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Import" };

function statusClass(status: string): string {
  if (status === "finished") return "badge ok";
  if (status === "failed") return "badge warn";
  return "badge";
}

export default async function ImportPage() {
  let runs: ImportRunListRow[] = [];
  let error: string | null = null;

  try {
    runs = await listImportRuns();
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount = runs.filter((run) => isExampleText(run.source_name)).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Import</p>
          <h1>Import runs</h1>
          <p className="lede">
            One local CSV or XLSX export at a time. Dry run is the default and writes this report
            only.             Apply writes products and SKUs, customers and orders, shipments, return scans, or a
            submitted opening count. The same source key with the same content stays unchanged. A
            changed row waits here for a person. History imports write no stock movement. Opening
            stock is posted only when a count is approved.
          </p>
        </div>
        <p className="muted">
          {runs.length} runs · <Link href="/import/reconcile">Cutover reconcile</Link>
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these runs used an EXAMPLE file. They are
          not the stock sheet or the order sheet. Remove them with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>Run a file</h2>
        <p className="muted">
          Dry run: <code>pnpm import:skus -- --file examples/sku-master.example.csv</code>
        </p>
        <p className="muted">
          Apply: <code>pnpm import:skus -- --file examples/sku-master.example.csv --apply</code>
        </p>
        <p className="muted">
          Orders, then manual orders:{" "}
          <code>pnpm import:orders -- --file examples/orders.example.csv</code>
          {" · "}
          <code>pnpm import:manual-orders -- --file examples/manual-orders.example.csv</code>
        </p>
        <p className="muted">
          Shipments, after those orders are applied:{" "}
          <code>pnpm import:shipments -- --file examples/orders.example.csv</code>
          {" · "}
          <code>pnpm import:shipments -- --file examples/manual-orders.example.csv --kind manual</code>
        </p>
        <p className="muted">
          Returns scans, after the shipments:{" "}
          <code>pnpm import:returns -- --file examples/returns-scan.example.csv</code>
        </p>
        <p className="muted">
          Opening stock, from a physical count, after SKUs exist:{" "}
          <code>pnpm import:opening-stock -- --file examples/opening-stock.example.csv</code>
        </p>
        <p className="muted">
          Courier statement, after shipments exist:{" "}
          <code>
            pnpm import:courier-statement -- --file examples/courier-mp.example.csv --courier mnp
            --account 18A675 --statement-ref EX-MP-FILE-9001
          </code>
        </p>
        <p className="muted">
          The file stays on this machine. The command does not open Google Sheets, Shopify, or a
          courier portal. On a dry run, the Imported column is the count apply would write.
        </p>
      </section>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Area</th>
              <th>Source</th>
              <th>Mode</th>
              <th>Status</th>
              <th>Read</th>
              <th>Imported</th>
              <th>Unchanged</th>
              <th>Changed</th>
              <th>Review</th>
              <th>Error</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 ? (
              <tr>
                <td colSpan={12}>No import runs yet. A dry run of an example file is one of the commands above.</td>
              </tr>
            ) : (
              runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <Link href={`/import/${run.id}`}>{run.id}</Link>
                  </td>
                  <td>{areaLabel(run.area)}</td>
                  <td>
                    {run.source_name}
                    {isExampleText(run.source_name) ? <span className="badge warn"> Example</span> : null}
                  </td>
                  <td>{modeLabel(run.mode)}</td>
                  <td>
                    <span className={statusClass(run.status)}>{statusLabel(run.status)}</span>
                  </td>
                  <td>{run.rows_read}</td>
                  <td>{run.rows_imported}</td>
                  <td>{run.rows_unchanged}</td>
                  <td>{run.rows_changed}</td>
                  <td>{run.rows_to_review}</td>
                  <td>{run.rows_error}</td>
                  <td>{formatPktDateTime(run.started_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
