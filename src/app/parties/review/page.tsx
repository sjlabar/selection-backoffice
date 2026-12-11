import Link from "next/link";
import { confirmDistinct, voidDuplicate } from "@/app/parties/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr } from "@/lib/format";
import { billTypeLabel } from "@/lib/party-format";
import {
  listImportReview,
  listOpenItems,
  listParties,
  listPossibleDuplicates,
  listTotalChecks,
  type DuplicateGroupRow,
  type ImportReviewRow,
  type OpenItemRow,
  type PartyListRow,
  type TotalCheckRow,
} from "@/lib/parties";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function PartyReviewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let overdue: { party: PartyListRow; items: OpenItemRow[] }[] = [];
  let imports: ImportReviewRow[] = [];
  let duplicates: DuplicateGroupRow[] = [];
  let totals: TotalCheckRow[] = [];
  let loadError: string | null = null;
  try {
    const [parties, importRows, duplicateRows, totalRows] = await Promise.all([
      listParties({ q: null, role: null }),
      listImportReview(),
      listPossibleDuplicates(),
      listTotalChecks(),
    ]);
    imports = importRows;
    duplicates = duplicateRows;
    totals = totalRows;
    const open = await Promise.all(
      parties.map(async (party) => ({ party, items: (await listOpenItems(party.id)).filter((item) => item.is_overdue) })),
    );
    overdue = open.filter((row) => row.items.length > 0);
  } catch (err) {
    loadError = safeDbError(err);
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/parties">Parties</Link>
      </p>
      <header>
        <p className="eyebrow">Parties</p>
        <h1>Review</h1>
        <p className="lede">
          Overdue amounts, bills flagged as a possible copy, and any header that does not match its lines or payments.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}

      <section id="overdue">
        <h2>Overdue (15 days)</h2>
        {overdue.length === 0 ? <p>Nothing overdue.</p> : null}
        {overdue.map(({ party, items }) => (
          <div key={party.id}>
            <h3>
              <Link href={`/parties/${party.id}`}>{party.party_code}</Link> {party.name}
            </h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Ref</th>
                    <th>Due</th>
                    <th>Open</th>
                    <th>Days</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={`${party.id}-${item.ref}`}>
                      <td>{item.ref}</td>
                      <td>{item.due_date ? formatPktDate(item.due_date) : "—"}</td>
                      <td>{formatPkr(item.open_amount)}</td>
                      <td>{item.days_past_due}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </section>

      <section id="import-duplicates">
        <h2>Import duplicate review</h2>
        {imports.length === 0 ? <p>No flagged bills.</p> : null}
        {imports.map((row) => (
          <article key={row.flagged_bill_id} className="panel">
            <p>
              <Link href={`/parties/bills/${row.flagged_bill_id}`}>{row.flagged_bill_no}</Link>{" "}
              {formatPktDate(row.flagged_date)} {formatPkr(row.flagged_amount)} ({row.flagged_lines} lines) beside{" "}
              <Link href={`/parties/bills/${row.suspected_bill_id}`}>{row.suspected_bill_no}</Link>{" "}
              {formatPkr(row.suspected_amount)} ({row.suspected_lines} lines).
            </p>
            <form action={confirmDistinct} className="form-grid">
              <CsrfField />
              <input type="hidden" name="bill_id" value={row.flagged_bill_id} />
              <p>
                <label htmlFor={`note-${row.flagged_bill_id}`}>Note</label>
                <input id={`note-${row.flagged_bill_id}`} name="review_note" />
              </p>
              <p className="form-actions">
                <button type="submit">Confirm distinct</button>
              </p>
            </form>
            <form action={voidDuplicate}>
              <CsrfField />
              <input type="hidden" name="bill_id" value={row.flagged_bill_id} />
              <input type="hidden" name="void_reason" value={`Duplicate of ${row.suspected_bill_no}`} />
              <button type="submit">Void as duplicate</button>
            </form>
          </article>
        ))}
      </section>

      <section id="same-day">
        <h2>Same party, date, and amount</h2>
        {duplicates.length === 0 ? <p>No repeated bills.</p> : null}
        <ul>
          {duplicates.map((row) => (
            <li key={`${row.bill_date}-${row.bill_type}-${row.net_amount}`}>
              {formatPktDate(row.bill_date)} {billTypeLabel(row.bill_type)} {formatPkr(row.net_amount)}:{" "}
              {row.bill_nos.join(", ")}
            </li>
          ))}
        </ul>
      </section>

      <section id="totals">
        <h2>Bill total mismatch</h2>
        {totals.length === 0 ? <p>Headers, lines, and payments agree.</p> : null}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Bill</th>
                <th>Net</th>
                <th>Lines</th>
                <th>Payments</th>
              </tr>
            </thead>
            <tbody>
              {totals.map((row) => (
                <tr key={row.bill_id}>
                  <td>
                    <Link href={`/parties/bills/${row.bill_id}`}>{row.bill_no}</Link>
                  </td>
                  <td>{formatPkr(row.net_amount)}</td>
                  <td>{formatPkr(row.lines_total)}</td>
                  <td>{formatPkr(row.payments_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
