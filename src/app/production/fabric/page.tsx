import Link from "next/link";
import { createFabricPurchase } from "@/app/production/actions";
import { DecideForm } from "@/app/production/decide-form";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { expenseStatusLabel } from "@/lib/expense-format";
import { listFabricPurchases, listSuppliers, type FabricPurchaseRow, type PartyOption } from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Fabric purchase" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function FabricPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let rows: FabricPurchaseRow[] = [];
  let suppliers: PartyOption[] = [];
  let loadError: string | null = null;
  try {
    [rows, suppliers] = await Promise.all([listFabricPurchases(), listSuppliers()]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const example = rows.some((row) => isExampleText(row.notes) || row.purchase_no.startsWith("P-EX-"));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/production">Production</Link>
      </p>
      <header>
        <p className="eyebrow">Production</p>
        <h1>Fabric purchase</h1>
        <p className="lede">
          Fabric is meters, not a SKU. An approved purchase is what we owe the supplier. It shows on
          the party ledger as a negative amount. Paid and balance are not typed here.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Purchases marked EXAMPLE are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>New purchase</h2>
        <form className="form-grid" action={createFabricPurchase}>
          <CsrfField />
          <p>
            <label htmlFor="purchase_date">Date</label>
            <input id="purchase_date" name="purchase_date" type="date" required />
          </p>
          <p>
            <label htmlFor="supplier_id">Supplier</label>
            <select id="supplier_id" name="supplier_id" required defaultValue="">
              <option value="">Pick a supplier</option>
              {suppliers.map((party) => (
                <option key={party.id} value={party.id}>
                  {party.party_code} {party.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="fabric_type">Fabric</label>
            <input id="fabric_type" name="fabric_type" required />
          </p>
          <p>
            <label htmlFor="design_colour">Design or colour</label>
            <input id="design_colour" name="design_colour" />
          </p>
          <p>
            <label htmlFor="qty_meters">Meters</label>
            <input id="qty_meters" name="qty_meters" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="rate_per_meter">Rate per meter</label>
            <input id="rate_per_meter" name="rate_per_meter" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="invoice_ref">Invoice</label>
            <input id="invoice_ref" name="invoice_ref" />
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
        <p className="muted">
          Entry is stored under your name. The Owner or a Manager approves it, and that person is
          not the one who entered it unless they are the Owner.
        </p>
      </section>

      <section>
        <h2>Purchases</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>No</th>
                <th>Date</th>
                <th>Supplier</th>
                <th>Fabric</th>
                <th>Meters</th>
                <th>Rate</th>
                <th>Total</th>
                <th>Left</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={10}>No fabric purchases yet.</td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.purchase_no}</td>
                    <td>{formatPktDate(row.purchase_date)}</td>
                    <td>{row.supplier_name}</td>
                    <td>
                      {row.fabric_type}
                      {row.design_colour ? ` · ${row.design_colour}` : ""}
                    </td>
                    <td>{row.qty_meters}</td>
                    <td>{formatPkr(row.rate_per_meter)}</td>
                    <td>{formatPkr(row.total_cost)}</td>
                    <td>{row.meters_left ?? "—"}</td>
                    <td>{expenseStatusLabel(row.status)}</td>
                    <td>
                      <DecideForm kind="fabric_purchase" id={row.id} status={row.status} back="/production/fabric" />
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
