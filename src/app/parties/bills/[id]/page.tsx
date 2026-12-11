import Link from "next/link";
import { notFound } from "next/navigation";
import { voidBill } from "@/app/parties/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { billStatusClass, billTypeLabel, creditLimitWarning } from "@/lib/party-format";
import { getBill, getParty, listBillAudit, type BillAuditRow, type BillDetail } from "@/lib/parties";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function BillPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();
  const query = await searchParams;
  const notice = one(query.notice);
  const error = one(query.error);

  let bill: BillDetail | null = null;
  let audit: BillAuditRow[] = [];
  let warning: string | null = null;
  let loadError: string | null = null;
  try {
    bill = await getBill(id);
    if (bill) {
      audit = await listBillAudit(id);
      if (bill.party_id && bill.bill_type === "credit_sale" && bill.status === "active") {
        const party = await getParty(bill.party_id);
        if (party) {
          warning = creditLimitWarning(
            Number(party.balance),
            party.credit_limit === null ? null : Number(party.credit_limit),
          );
        }
      }
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !bill) notFound();
  if (!bill) {
    return (
      <div className="stack">
        <p className="error">{loadError}</p>
      </div>
    );
  }

  const history = (bill.source_key ?? "").startsWith("sheet_");

  return (
    <div className="stack">
      <p className="back-link">
        <Link href={bill.party_id ? `/parties/${bill.party_id}` : "/parties"}>Back</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">{billTypeLabel(bill.bill_type)}</p>
          <h1>{bill.bill_no}</h1>
          <p className="lede">
            {formatPktDate(bill.bill_date)} · {bill.party_name ?? bill.walk_in_name ?? "No party"} · Net{" "}
            {formatPkr(bill.net_amount)}
          </p>
        </div>
        {bill.status === "active" ? (
          <p className="muted">
            <Link href={`/parties/bills/${bill.id}/edit`}>Edit</Link>
          </p>
        ) : null}
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}
      {isExampleText(bill.notes) ? <p className="banner">Example bill. Synthetic.</p> : null}
      {warning ? <p className="banner">{warning} The bill is kept.</p> : null}
      {bill.review_status === "possible_duplicate" ? (
        <p className="banner">Flagged as a possible duplicate. It does not count in the balance or in stock.</p>
      ) : null}
      {history ? (
        <p className="muted">History import. Stock was not posted. The opening count already holds those pieces.</p>
      ) : null}

      <section className="panel">
        <p>
          Status <span className={billStatusClass(bill.status)}>{bill.status}</span>
          {bill.due_date ? ` · Due ${formatPktDate(bill.due_date)}` : ""}
          {bill.original_bill_no ? ` · Returns ${bill.original_bill_no}` : ""}
        </p>
        <p>
          Subtotal {formatPkr(bill.subtotal)} · Discount {formatPkr(bill.discount)} · Net {formatPkr(bill.net_amount)}
        </p>
        {bill.notes ? <p>{bill.notes}</p> : null}
        {bill.void_reason ? <p>Void reason: {bill.void_reason}</p> : null}
        <p className="muted">Bill-line cost and margin are not on this screen. Only the Owner can see cost.</p>
      </section>

      {bill.lines.length > 0 ? (
        <section>
          <h2>Lines</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Qty</th>
                  <th>Rate</th>
                  <th>Amount</th>
                  <th>To</th>
                </tr>
              </thead>
              <tbody>
                {bill.lines.map((line) => (
                  <tr key={line.id}>
                    <td>{line.sku_code}</td>
                    <td>{line.qty}</td>
                    <td>{formatPkr(line.rate)}</td>
                    <td>{formatPkr(line.line_amount)}</td>
                    <td>{line.to_location_code ?? (bill.bill_type === "return" ? "WH" : "—")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {bill.payments.length > 0 ? (
        <section>
          <h2>Payments received</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Amount</th>
                  <th>Reference</th>
                </tr>
              </thead>
              <tbody>
                {bill.payments.map((pay) => (
                  <tr key={pay.id}>
                    <td>{pay.is_offset ? `Offset: ${pay.offset_note}` : (pay.account_name ?? "—")}</td>
                    <td>{formatPkr(pay.amount)}</td>
                    <td>{pay.reference ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {bill.status === "active" ? (
        <section className="panel">
          <h2>Void</h2>
          <form action={voidBill} className="form-grid">
            <CsrfField />
            <input type="hidden" name="bill_id" value={bill.id} />
            <p>
              <label htmlFor="void_reason">Reason</label>
              <input id="void_reason" name="void_reason" required />
            </p>
            <p>
              <label>
                <input type="checkbox" name="negative_override" value="1" /> Allow stock below zero
              </label>
              <input name="override_reason" placeholder="Override reason" />
            </p>
            <p className="form-actions">
              <button type="submit">Void bill</button>
            </p>
          </form>
        </section>
      ) : null}

      <section>
        <h2>Audit</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Action</th>
                <th>By</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {audit.map((row, index) => (
                <tr key={`${row.action}-${index}`}>
                  <td>{formatPktDateTime(row.changed_at)}</td>
                  <td>{row.action}</td>
                  <td>{row.changed_by_name ?? "—"}</td>
                  <td>{row.reason ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
