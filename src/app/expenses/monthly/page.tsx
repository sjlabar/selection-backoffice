import Link from "next/link";
import { createCategory, renameCategory, retireCategory } from "@/app/expenses/actions";
import { safeDbError } from "@/lib/db";
import { PNL_GROUPS, pnlGroupLabel } from "@/lib/expense-format";
import { formatPktDate, formatPkr } from "@/lib/format";
import {
  listExpenseCategories,
  listMonthlyByCategory,
  listMonthlyPnl,
  type ExpenseCategoryOption,
  type MonthlyCategoryRow,
  type MonthlyPnlRow,
} from "@/lib/expenses";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Monthly expenses" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function money(value: string | null): string {
  return formatPkr(value ?? "0");
}

const PNL_COLUMNS: { key: keyof MonthlyPnlRow; label: string }[] = [
  { key: "advertising", label: "Advertising" },
  { key: "ads_tax_charges", label: "Ads tax" },
  { key: "courier_non_cod", label: "Courier non-COD" },
  { key: "staff", label: "Staff" },
  { key: "premises_utilities", label: "Premises" },
  { key: "packing_material", label: "Packing" },
  { key: "transport", label: "Transport" },
  { key: "office_misc", label: "Office and misc" },
  { key: "software_subscriptions", label: "Software" },
  { key: "production_extra", label: "Production extra" },
  { key: "operating_expenses_total", label: "Operating total" },
  { key: "production_lot_cost", label: "Lot cost" },
];

export default async function MonthlyExpensesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);
  const month = /^\d{4}-\d{2}$/.test(one(params.month)) ? one(params.month) : null;

  let byCategory: MonthlyCategoryRow[] = [];
  let byPnl: MonthlyPnlRow[] = [];
  let categories: ExpenseCategoryOption[] = [];
  let loadError: string | null = null;
  try {
    [byCategory, byPnl, categories] = await Promise.all([
      listMonthlyByCategory(month),
      listMonthlyPnl(),
      listExpenseCategories(false),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const pnlRows = month === null ? byPnl : byPnl.filter((row) => row.month.startsWith(month));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/expenses">Expenses</Link>
      </p>
      <header>
        <p className="eyebrow">Expenses</p>
        <h1>Monthly expenses</h1>
        <p className="lede">
          Approved rows only. A reversal counts as minus. Lot-linked production cost is kept out of
          the operating total. These figures are what a later P&amp;L will subtract from gross profit.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}

      <section className="panel">
        <form className="filters" method="get" action="/expenses/monthly">
          <label>
            Month
            <input name="month" type="month" defaultValue={month ?? ""} />
          </label>
          <p className="form-actions">
            <button type="submit">Show</button>
            {month ? <Link href="/expenses/monthly">All months</Link> : null}
          </p>
        </form>
      </section>

      <section>
        <h2>By P&amp;L group</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Month</th>
                {PNL_COLUMNS.map((column) => (
                  <th key={column.key}>{column.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pnlRows.length === 0 ? (
                <tr>
                  <td colSpan={PNL_COLUMNS.length + 1}>No approved expenses in this range.</td>
                </tr>
              ) : (
                pnlRows.map((row) => (
                  <tr key={row.month}>
                    <td>{formatPktDate(row.month)}</td>
                    {PNL_COLUMNS.map((column) => (
                      <td key={column.key}>{money(row[column.key] as string | null)}</td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>By category</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Month</th>
                <th>Category</th>
                <th>P&amp;L group</th>
                <th>Rows</th>
                <th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {byCategory.length === 0 ? (
                <tr>
                  <td colSpan={5}>No approved expenses in this range.</td>
                </tr>
              ) : (
                byCategory.map((row) => (
                  <tr key={`${row.month}-${row.category_code}-${row.pnl_group}`}>
                    <td>{formatPktDate(row.month)}</td>
                    <td>{row.category_name}</td>
                    <td>{pnlGroupLabel(row.pnl_group)}</td>
                    <td>{row.rows_count}</td>
                    <td>{formatPkr(row.amount)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <h2>Categories</h2>
        <p className="muted">
          Names can change. The code and the P&amp;L group stay, so the monthly columns do not break.
          A retired category is hidden on the entry form and kept on old rows. These changes are
          saved under your name. The Owner or a Manager can change a category.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Name</th>
                <th>P&amp;L group</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {categories.map((category) => (
                <tr key={category.code}>
                  <td>{category.code}</td>
                  <td>
                    {category.name}
                    {category.is_auto_only ? <span className="badge"> Auto</span> : null}
                    {category.is_active ? null : <span className="badge"> Retired</span>}
                  </td>
                  <td>{pnlGroupLabel(category.pnl_group)}</td>
                  <td>
                    {category.is_active && !category.is_auto_only ? (
                      <form action={retireCategory}>
                        <CsrfField />
                        <input type="hidden" name="code" value={category.code} />
                        <button type="submit">Retire</button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h3>Rename</h3>
        <form className="form-grid" action={renameCategory}>
          <CsrfField />
          <p>
            <label htmlFor="rename_code">Code</label>
            <select id="rename_code" name="code" required>
              {categories.map((category) => (
                <option key={category.code} value={category.code}>
                  {category.code}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="rename_name">New name</label>
            <input id="rename_name" name="name" required />
          </p>
          <p className="form-actions">
            <button type="submit">Rename</button>
          </p>
        </form>
        <h3>Add</h3>
        <form className="form-grid" action={createCategory}>
          <CsrfField />
          <p>
            <label htmlFor="new_code">Code</label>
            <input id="new_code" name="code" required placeholder="STAFF_BONUS" />
          </p>
          <p>
            <label htmlFor="new_name">Name</label>
            <input id="new_name" name="name" required />
          </p>
          <p>
            <label htmlFor="new_group">P&amp;L group</label>
            <select id="new_group" name="pnl_group" required defaultValue="office_misc">
              {PNL_GROUPS.filter(([code]) => code !== "production_lot_cost").map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </p>
          <p className="form-actions">
            <button type="submit">Add category</button>
          </p>
        </form>
      </section>
    </div>
  );
}
