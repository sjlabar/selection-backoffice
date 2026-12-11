import Link from "next/link";
import { startCount } from "@/app/stock/counts/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { listCountSessions, type CountSessionListRow } from "@/lib/stock-counts";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Opening count" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function statusLabel(status: string): string {
  if (status === "draft") return "Draft";
  if (status === "submitted") return "Submitted";
  if (status === "approved") return "Approved";
  return status;
}

export default async function OpeningCountsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const errorParam = one(params.error);

  let sessions: CountSessionListRow[] = [];
  let loadError: string | null = null;
  try {
    sessions = await listCountSessions();
  } catch (err) {
    loadError = safeDbError(err);
  }

  const exampleCount = sessions.filter(
    (session) => isExampleText(session.source_name) || isExampleText(session.notes),
  ).length;

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/stock">Stock</Link>
      </p>
      <header>
        <p className="eyebrow">Stock</p>
        <h1>Opening count</h1>
        <p className="lede">
          Opening stock comes from a physical count, per SKU and location. A session stays a draft
          until it is submitted. A manager or the owner approves it. Approval posts one opening
          balance per line. Nothing is posted before that. A file import does the same job:{" "}
          <code>pnpm import:opening-stock -- --file examples/opening-stock.example.csv</code>.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {errorParam ? <p className="error">{errorParam}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these counts are marked EXAMPLE. They are
          not a real warehouse count. Remove them with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>New draft</h2>
        <form className="form-grid" action={startCount}>
          <CsrfField />
          <label>
            Note
            <input name="notes" autoComplete="off" placeholder="Optional. Warehouse count, cutover date." />
          </label>
          <div className="form-actions">
            <button type="submit">Start a draft count</button>
          </div>
        </form>
        <p className="muted">The draft is stored under your name.</p>
      </section>

      <section className="panel">
        <h2>Sessions</h2>
        {sessions.length === 0 ? (
          <p className="muted">No counts yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Count</th>
                  <th>Status</th>
                  <th>Lines</th>
                  <th>Snapshot</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((session) => (
                  <tr key={session.id}>
                    <td>
                      <Link href={`/stock/counts/${session.id}`}>{session.source_name}</Link>
                      {isExampleText(session.source_name) || isExampleText(session.notes) ? (
                        <span className="badge warn"> Example</span>
                      ) : null}
                      {session.notes ? <div className="muted">{session.notes}</div> : null}
                    </td>
                    <td>{statusLabel(session.status)}</td>
                    <td>{session.line_count}</td>
                    <td>{formatPktDateTime(session.snapshot_taken_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
