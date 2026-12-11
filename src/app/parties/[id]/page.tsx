import Link from "next/link";
import { notFound } from "next/navigation";
import { updateOpening } from "@/app/parties/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { ageingBucket, ageingBucketLabel, billTypeLabel, creditLimitWarning, type AgeingBucket } from "@/lib/party-format";
import { getParty, listBills, listLedger, listOpenItems, type BillListRow, type LedgerRow, type OpenItemRow, type PartyDetail } from "@/lib/parties";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function PartyLedgerPage({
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

  let party: PartyDetail | null = null;
  let ledger: LedgerRow[] = [];
  let openItems: OpenItemRow[] = [];
  let bills: BillListRow[] = [];
  let loadError: string | null = null;
  try {
    party = await getParty(id);
    if (party) {
      [ledger, openItems, bills] = await Promise.all([listLedger(id), listOpenItems(id), listBills(id)]);
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !party) notFound();
  if (!party) {
    return (
      <div className="stack">
        <p className="error">{loadError}</p>
      </div>
    );
  }

  const buckets = new Map<AgeingBucket, number>();
  for (const item of openItems) {
    const bucket = ageingBucket(item.days_past_due, Number(item.open_amount));
    if (!bucket) continue;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + Number(item.open_amount));
  }
  const warning = creditLimitWarning(Number(party.balance), party.credit_limit === null ? null : Number(party.credit_limit));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/parties">Parties</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">
            {party.party_code} {party.name}
          </p>
          <h1>Ledger</h1>
          <p className="lede">
            Balance {formatPkr(party.balance)}. Positive means the party owes us. Limit{" "}
            {party.credit_limit === null ? "not set" : formatPkr(party.credit_limit)}.
          </p>
        </div>
        <p className="muted">
          <Link href={`/parties/bills/new?party=${party.id}`}>New bill</Link>
          {" · "}
          <Link href={`/parties/payments/new?party=${party.id}`}>Payment received</Link>
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}
      {isExampleText(party.notes) ? (
        <p className="banner">
          <strong>Example data.</strong> This party is synthetic.
        </p>
      ) : null}
      {warning ? <p className="banner">{warning}</p> : null}

      <section>
        <h2>Ageing</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {(["not_due", "d1_15", "d16_30", "d31_60", "d61"] as const).map((bucket) => (
                  <th key={bucket}>{ageingBucketLabel(bucket)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {(["not_due", "d1_15", "d16_30", "d31_60", "d61"] as const).map((bucket) => (
                  <td key={bucket}>{formatPkr(buckets.get(bucket) ?? 0)}</td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Running balance</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Ref</th>
                <th>Type</th>
                <th>Debit (+)</th>
                <th>Credit (−)</th>
                <th>Running balance</th>
              </tr>
            </thead>
            <tbody>
              {ledger.length === 0 ? (
                <tr>
                  <td colSpan={6}>No balance movements yet.</td>
                </tr>
              ) : (
                ledger.map((row) => {
                  const amount = Number(row.signed_amount);
                  return (
                    <tr key={`${row.ref}-${row.entry_date}-${row.doc_id ?? "opening"}`}>
                      <td>{formatPktDate(row.entry_date)}</td>
                      <td>
                        {row.doc_id ? <Link href={`/parties/bills/${row.doc_id}`}>{row.ref}</Link> : row.ref}
                      </td>
                      <td>{billTypeLabel(row.entry_kind)}</td>
                      <td>{amount > 0 ? formatPkr(amount) : ""}</td>
                      <td>{amount < 0 ? formatPkr(Math.abs(amount)) : ""}</td>
                      <td>{formatPkr(row.running_balance)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section id="open-items">
        <h2>Open items</h2>
        <p className="muted">Oldest first. Payments, returns, and adjustments clear the oldest amount. Overdue uses 15 days unless this party has its own terms.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Ref</th>
                <th>Due</th>
                <th>Open amount</th>
                <th>Days past due</th>
              </tr>
            </thead>
            <tbody>
              {openItems.length === 0 ? (
                <tr>
                  <td colSpan={5}>Nothing open.</td>
                </tr>
              ) : (
                openItems.map((item) => (
                  <tr key={`${item.ref}-${item.entry_date}`}>
                    <td>{formatPktDate(item.entry_date)}</td>
                    <td>{item.ref}</td>
                    <td>{item.due_date ? formatPktDate(item.due_date) : "—"}</td>
                    <td>{formatPkr(item.open_amount)}</td>
                    <td>{item.is_overdue ? item.days_past_due : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Bills</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th>Type</th>
                <th>Net</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {bills.map((bill) => (
                <tr key={bill.id}>
                  <td>
                    <Link href={`/parties/bills/${bill.id}`}>{bill.bill_no}</Link>
                  </td>
                  <td>{formatPktDate(bill.bill_date)}</td>
                  <td>{billTypeLabel(bill.bill_type)}</td>
                  <td>{formatPkr(bill.net_amount)}</td>
                  <td>
                    {bill.status}
                    {bill.review_status !== "none" ? ` · ${bill.review_status}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" id="opening">
        <h2>Opening balance</h2>
        <p className="muted">
          Now {formatPkr(party.opening_balance)}
          {party.opening_date ? ` on ${formatPktDate(party.opening_date)}` : ""}. Only the Owner can change
          it. The bill screens cannot.
        </p>
        <form action={updateOpening} className="form-grid">
          <CsrfField />
          <input type="hidden" name="party_id" value={party.id} />
          <p>
            <label htmlFor="opening_balance">Balance</label>
            <input id="opening_balance" name="opening_balance" defaultValue={party.opening_balance} required />
          </p>
          <p>
            <label htmlFor="opening_date">Date</label>
            <input id="opening_date" name="opening_date" type="date" defaultValue={party.opening_date ?? ""} />
          </p>
          <p>
            <label htmlFor="reason">Reason</label>
            <input id="reason" name="reason" required />
          </p>
          <p className="form-actions">
            <button type="submit">Update opening</button>
          </p>
        </form>
      </section>
    </div>
  );
}
