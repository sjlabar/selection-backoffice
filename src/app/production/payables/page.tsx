import Link from "next/link";
import { createSupplierPayment } from "@/app/production/actions";
import { DecideForm } from "@/app/production/decide-form";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { expenseStatusLabel } from "@/lib/expense-format";
import { listMoneyAccounts, type MoneyAccountOption } from "@/lib/expenses";
import {
  listLotOptions,
  listPayables,
  listSupplierPayments,
  listSuppliers,
  type LotOption,
  type PayableRow,
  type PartyOption,
  type SupplierPaymentRow,
} from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Supplier payables" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function PayablesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let payables: PayableRow[] = [];
  let payments: SupplierPaymentRow[] = [];
  let suppliers: PartyOption[] = [];
  let accounts: MoneyAccountOption[] = [];
  let lots: LotOption[] = [];
  let loadError: string | null = null;
  try {
    [payables, payments, suppliers, accounts, lots] = await Promise.all([
      listPayables(),
      listSupplierPayments(),
      listSuppliers(),
      listMoneyAccounts(),
      listLotOptions(),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const example = payments.some((row) => isExampleText(row.notes));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/production">Production</Link>
      </p>
      <header>
        <p className="eyebrow">Production</p>
        <h1>Supplier payables</h1>
        <p className="lede">
          What we owe is the approved fabric and charges, minus approved payments. A payment comes
          out of a money account. It is not an expense.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Payments marked EXAMPLE are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section>
        <h2>We owe</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Party</th>
                <th>Name</th>
                <th>We owe</th>
              </tr>
            </thead>
            <tbody>
              {payables.length === 0 ? (
                <tr>
                  <td colSpan={3}>No supplier balance is negative.</td>
                </tr>
              ) : (
                payables.map((row) => (
                  <tr key={row.party_id}>
                    <td>
                      <Link href={`/parties/${row.party_id}`}>{row.party_code}</Link>
                    </td>
                    <td>{row.name}</td>
                    <td>{formatPkr(row.we_owe)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <h2>Pay a supplier</h2>
        <form className="form-grid" action={createSupplierPayment}>
          <CsrfField />
          <input type="hidden" name="back" value="/production/payables" />
          <p>
            <label htmlFor="party_id">Supplier</label>
            <select id="party_id" name="party_id" required defaultValue="">
              <option value="">Pick a supplier</option>
              {suppliers.map((party) => (
                <option key={party.id} value={party.id}>
                  {party.party_code} {party.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="payment_date">Date</label>
            <input id="payment_date" name="payment_date" type="date" required />
          </p>
          <p>
            <label htmlFor="amount">Amount</label>
            <input id="amount" name="amount" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="account_id">Paid from</label>
            <select id="account_id" name="account_id" required defaultValue="">
              <option value="">Pick an account</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="lot_id">Lot</label>
            <select id="lot_id" name="lot_id" defaultValue="">
              <option value="">Not for one lot</option>
              {lots.map((lot) => (
                <option key={lot.id} value={lot.id}>
                  {lot.lot_no} {lot.design_name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="payment_reference">Reference</label>
            <input id="payment_reference" name="payment_reference" />
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit" name="submit_now" value="0">
              Save draft
            </button>
            <button type="submit" name="submit_now" value="1">
              Submit for approval
            </button>
          </p>
        </form>
      </section>

      <section>
        <h2>Payments</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Supplier</th>
                <th>Lot</th>
                <th>Account</th>
                <th>Amount</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {payments.length === 0 ? (
                <tr>
                  <td colSpan={7}>No supplier payments yet.</td>
                </tr>
              ) : (
                payments.map((row) => (
                  <tr key={row.id}>
                    <td>{formatPktDate(row.payment_date)}</td>
                    <td>{row.party_name}</td>
                    <td>{row.lot_no ?? "—"}</td>
                    <td>{row.account_name}</td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>{expenseStatusLabel(row.status)}</td>
                    <td>
                      <DecideForm kind="supplier_payment" id={row.id} status={row.status} back="/production/payables" />
                    </td>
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
