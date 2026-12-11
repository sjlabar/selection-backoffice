import Link from "next/link";
import { safeDbError } from "@/lib/db";
import {
  expenseSourceLabel,
  expenseStatusClass,
  expenseStatusLabel,
  hasExpenseFilters,
  parseExpenseFilters,
  pnlGroupLabel,
  EXPENSE_STATUSES,
} from "@/lib/expense-format";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import {
  listExpenseCategories,
  listExpenses,
  type ExpenseCategoryOption,
  type ExpenseListRow,
} from "@/lib/expenses";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Expenses" };

export default async function ExpensesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = parseExpenseFilters(params);
  const formKey = [filters.q, filters.status, filters.category, filters.month].join("\0");

  let rows: ExpenseListRow[] = [];
  let categories: ExpenseCategoryOption[] = [];
  let loadError: string | null = null;
  try {
    [rows, categories] = await Promise.all([listExpenses(filters), listExpenseCategories(false)]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const example = rows.some((row) => isExampleText(row.notes) || isExampleText(row.description));

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Expenses</p>
          <h1>Expense list</h1>
          <p className="lede">
            Every expense is a draft or submitted, then approved, then voided. Only approved rows
            count in the monthly totals. Personal spending from a business account is Misc.
          </p>
        </div>
        <p className="muted">
          <Link href="/expenses/new">New expense</Link>
          {" · "}
          <Link href="/expenses/approval">Approval queue</Link>
          {" · "}
          <Link href="/expenses/monthly">Monthly</Link>
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}

      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Rows marked EXAMPLE are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <form key={formKey} className="filters" method="get" action="/expenses">
          <label className="search">
            Search
            <input name="q" defaultValue={filters.q ?? ""} placeholder="Number, paid to, description" />
          </label>
          <label>
            Status
            <select name="status" defaultValue={filters.status ?? ""}>
              <option value="">All</option>
              {EXPENSE_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {expenseStatusLabel(status)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Category
            <select name="category" defaultValue={filters.category ?? ""}>
              <option value="">All</option>
              {categories.map((category) => (
                <option key={category.code} value={category.code}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Month
            <input name="month" type="month" defaultValue={filters.month ?? ""} />
          </label>
          <p className="form-actions">
            <button type="submit">Filter</button>
            {hasExpenseFilters(filters) ? (
              <Link href="/expenses">Clear</Link>
            ) : null}
          </p>
        </form>
      </section>

      <section>
        <h2>{rows.length} expenses</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th>Category</th>
                <th>P&amp;L group</th>
                <th>Paid to</th>
                <th>Paid from</th>
                <th>Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8}>No expenses match. Enter one, or clear the filters.</td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/expenses/${row.id}`}>{row.expense_no}</Link>
                      {isExampleText(row.notes) || isExampleText(row.description) ? (
                        <span className="badge warn"> Example</span>
                      ) : null}
                    </td>
                    <td>{formatPktDate(row.expense_date)}</td>
                    <td>{row.category_name}</td>
                    <td>{pnlGroupLabel(row.pnl_group)}</td>
                    <td>{row.vendor_name ?? "—"}</td>
                    <td>{row.paid_from_name ?? "—"}</td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>
                      <span className={expenseStatusClass(row.status)}>{expenseStatusLabel(row.status)}</span>
                      <span className="muted"> {expenseSourceLabel(row.source)}</span>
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
