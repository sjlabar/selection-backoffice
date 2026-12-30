import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { bankCheckLabel, lineTypeLabel, matchLabel, settlementStatusLabel } from "@/lib/settlement-format";
import {
  listBankFlags,
  listCodMismatches,
  listCourierTotals,
  listDuplicateReviews,
  listPaidNotDelivered,
  listRemittedOpen,
  listStatements,
  listUnmatched,
  type BankFlagRow,
  type CodMismatchRow,
  type CourierTotal,
  type DuplicateReviewRow,
  type PaidNotDeliveredRow,
  type RemittedOpenRow,
  type QueueRow,
  type StatementListRow,
} from "@/lib/settlements";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Payments" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const session = await getSession().catch(() => null);
  const canEdit = session ? hasPermission(session.roles, "edit_payments") : false;
  let loadError: string | null = null;
  let totals: CourierTotal[] = [];
  let statements: StatementListRow[] = [];
  let unmatched: QueueRow[] = [];
  let mismatches: CodMismatchRow[] = [];
  let paidNotDelivered: PaidNotDeliveredRow[] = [];
  let bankFlags: BankFlagRow[] = [];
  let remittedOpen: RemittedOpenRow[] = [];
  let duplicates: DuplicateReviewRow[] = [];

  try {
    [totals, statements, unmatched, mismatches, paidNotDelivered, bankFlags, remittedOpen, duplicates] =
      await Promise.all([
        listCourierTotals(),
        listStatements(),
        listUnmatched(),
        listCodMismatches(),
        listPaidNotDelivered(),
        listBankFlags(),
        listRemittedOpen(),
        listDuplicateReviews(),
      ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const example = statements.some((row) => isExampleText(row.notes));

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Payments</p>
          <h1>Courier payments</h1>
          <p className="lede">
            A statement is one courier payment. Lines match a shipment by courier and CN. An unmatched
            CN, a COD difference, a second COD payment, and a delivered parcel with no payment stay on
            a list. Remitted means the matched COD line is on a statement marked received. Bank matched
            is separate, and the bank amount has to equal the printed net plus recorded adjustments
            exactly.
          </p>
        </div>
        <p className="muted">
          <Link href="/payments/pending">COD pending from courier</Link>
          {canEdit ? (
            <>
              {" · "}
              <Link href="/payments/upload">Upload a statement</Link>
            </>
          ) : null}
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      {example ? (
        <p className="banner">
          <strong>Example data.</strong> These statements are synthetic. They are not a courier portal
          export. Remove them with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>Import a statement</h2>
        <p className="muted">
          {canEdit ? (
            <>
              <Link href="/payments/upload">Upload a statement</Link> to preview a dry run and then
              confirm. The same file is rejected. Replace is only while the statement is still
              imported.
            </>
          ) : (
            "Owner, Manager, and Accountant can upload a statement."
          )}{" "}
          The CLI importer is still available for a local file. It does not open a courier portal.
        </p>
      </section>

      <section>
        <h2>Per courier</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Courier</th>
                <th>Statements</th>
                <th>COD on statements</th>
                <th>Net payable</th>
                <th>Delivered, not paid</th>
                <th>Of which late</th>
              </tr>
            </thead>
            <tbody>
              {totals.length === 0 ? (
                <tr>
                  <td colSpan={6}>No couriers yet.</td>
                </tr>
              ) : (
                totals.map((row) => (
                  <tr key={row.courier}>
                    <td>{row.courier}</td>
                    <td>{row.statements}</td>
                    <td>{formatPkr(row.cod)}</td>
                    <td>{formatPkr(row.net)}</td>
                    <td>
                      {row.pending_parcels} · {formatPkr(row.pending_cod)}
                    </td>
                    <td>{row.late_parcels}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Statements</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Statement</th>
                <th>Courier</th>
                <th>Account</th>
                <th>Date</th>
                <th>Status</th>
                <th>Lines</th>
                <th>Not matched</th>
                <th>Net</th>
              </tr>
            </thead>
            <tbody>
              {statements.length === 0 ? (
                <tr>
                  <td colSpan={8}>No statements yet. A dry run of an example file is the command above.</td>
                </tr>
              ) : (
                statements.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/payments/${row.id}`}>{row.statement_ref}</Link>
                      {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.courier}</td>
                    <td>
                      {row.account_no}
                      {row.account_name ? ` · ${row.account_name}` : ""}
                    </td>
                    <td>{row.statement_date ? formatPktDate(row.statement_date) : "—"}</td>
                    <td>
                      {settlementStatusLabel(row.status)}
                      {row.bank_matched_at ? <span className="badge ok"> Bank matched</span> : null}
                    </td>
                    <td>{row.line_count}</td>
                    <td>{row.unmatched}</td>
                    <td>{formatPkr(row.net_payable)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section id="unmatched">
        <h2>Unmatched lines</h2>
        <p className="muted">The CN is not on a shipment for that courier. Nothing was dropped.</p>
        <SimpleTable
          empty="No unmatched lines."
          headers={["CN", "Courier", "Statement", "Order ref", "COD", "Reason"]}
          rows={unmatched.map((row) => [
            row.cn_norm,
            row.courier,
            row.statement_ref,
            row.order_ref_raw ?? "—",
            formatPkr(row.cod_collected),
            row.reason,
          ])}
        />
      </section>

      <section id="cod-mismatch">
        <h2>COD mismatch</h2>
        <p className="muted">
          Collected COD differs from the shipment by more than PKR 1. These lines do not become
          Remitted when the statement is marked received.
        </p>
        <SimpleTable
          empty="No COD mismatches."
          headers={["CN", "Courier", "Statement", "Expected", "Collected", "Difference"]}
          rows={mismatches.map((row) => [
            row.cn_norm,
            row.courier,
            row.statement_ref,
            formatPkr(row.expected_cod),
            formatPkr(row.cod_collected),
            formatPkr(row.cod_difference),
          ])}
        />
      </section>

      <section id="paid-not-delivered">
        <h2>Paid, not delivered</h2>
        <SimpleTable
          empty="No COD payments on a parcel that is still not delivered."
          headers={["CN", "Courier", "Statement", "COD", "Shipment"]}
          rows={paidNotDelivered.map((row) => [
            row.cn_norm,
            row.courier,
            row.statement_ref,
            formatPkr(row.cod_collected),
            row.shipment_status,
          ])}
        />
      </section>

      <section id="duplicates">
        <h2>Duplicate COD lines</h2>
        <p className="muted">A CN already has a COD payment, or the same line is twice in one file. The extra row was not imported.</p>
        <SimpleTable
          empty="No duplicate COD lines waiting."
          headers={["Review", "Issue", "Source key", "Detail"]}
          rows={duplicates.map((row) => [row.id, row.issue_code, row.source_key, row.detail ?? "—"])}
        />
      </section>

      <section id="bank">
        <h2>Bank difference</h2>
        <p className="muted">
          {bankCheckLabel("bank_difference_flagged")}: the linked amount is not exactly the printed net
          plus recorded adjustments.
        </p>
        <SimpleTable
          empty="No bank differences."
          headers={["Statement", "Printed net", "Expected in the bank", "Received", "Difference"]}
          rows={bankFlags.map((row) => [
            row.statement_ref,
            formatPkr(row.net_payable),
            formatPkr(row.expected_bank_amount),
            formatPkr(row.bank_received),
            formatPkr(row.bank_difference),
          ])}
        />
      </section>

      <section id="remitted-open">
        <h2>Remitted, bank not matched</h2>
        <SimpleTable
          empty="No remitted order is waiting on a bank match."
          headers={["Order", "Statement", "Payment"]}
          rows={remittedOpen.map((row) => [row.order_no, row.statement_ref ?? "No statement", row.payment_display])}
        />
      </section>

      <p className="muted">
        Line types on a statement are {lineTypeLabel("cod_payment")}, {lineTypeLabel("charge_only")},{" "}
        {lineTypeLabel("return_charge")}, and {lineTypeLabel("adjustment")}. Match status is{" "}
        {matchLabel("matched")} or {matchLabel("unmatched")}. Charge rules are not in this step, so
        charged versus estimated stays empty.
      </p>
    </div>
  );
}

function SimpleTable({
  headers,
  rows,
  empty,
}: {
  headers: string[];
  rows: string[][];
  empty: string;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {headers.map((header) => (
              <th key={header}>{header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={headers.length}>{empty}</td>
            </tr>
          ) : (
            rows.map((row, index) => (
              <tr key={`${row[0]}-${index}`}>
                {row.map((cell, cellIndex) => (
                  <td key={`${headers[cellIndex]}-${cell}`}>{cell}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
