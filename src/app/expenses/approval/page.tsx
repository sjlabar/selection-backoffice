import Link from "next/link";
import { approveSelected, sendExpenseBack, submitDraft } from "@/app/expenses/actions";
import { safeDbError } from "@/lib/db";
import { expenseSourceLabel } from "@/lib/expense-format";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import {
  listDraftExpenses,
  listDuplicateExpenses,
  listPendingExpenses,
  listProductionExtra,
  type DraftExpenseRow,
  type DuplicateExpenseRow,
  type PendingExpenseRow,
  type ProductionExtraRow,
} from "@/lib/expenses";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Expense approval" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function ExpenseApprovalPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let pending: PendingExpenseRow[] = [];
  let drafts: DraftExpenseRow[] = [];
  let duplicates: DuplicateExpenseRow[] = [];
  let productionExtra: ProductionExtraRow[] = [];
  let loadError: string | null = null;
  try {
    [pending, drafts, duplicates, productionExtra] = await Promise.all([
      listPendingExpenses(),
      listDraftExpenses(),
      listDuplicateExpenses(),
      listProductionExtra(),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const approvable = pending.filter((row) => row.source !== "auto_tax");
  const example =
    pending.some((row) => isExampleText(row.notes)) || drafts.some((row) => isExampleText(row.notes));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/expenses">Expenses</Link>
      </p>
      <header>
        <p className="eyebrow">Expenses</p>
        <h1>Approval queue</h1>
        <p className="lede">
          Submitted expenses wait here. The Owner or a Manager approves them. The
          approver has to be a different person, unless they are the owner. SadaPay tax rows follow
          their Meta Ads row and are not approved on their own. Only approved rows count in the
          monthly totals.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Some of these rows are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section id="pending">
        <h2>Pending approval</h2>
        <form id="approve-batch" action={approveSelected}>
          <CsrfField />
        </form>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th></th>
                <th>Number</th>
                <th>Date</th>
                <th>Category</th>
                <th>Amount</th>
                <th>Entered by</th>
                <th>Days</th>
                <th>Send back</th>
              </tr>
            </thead>
            <tbody>
              {pending.length === 0 ? (
                <tr>
                  <td colSpan={8}>Nothing is waiting.</td>
                </tr>
              ) : (
                pending.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {row.source === "auto_tax" ? null : (
                        <input form="approve-batch" type="checkbox" name="expense_id" value={row.id} />
                      )}
                    </td>
                    <td>
                      <Link href={`/expenses/${row.id}`}>{row.expense_no}</Link>
                      {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{formatPktDate(row.expense_date)}</td>
                    <td>
                      {row.category}
                      <span className="muted"> {expenseSourceLabel(row.source)}</span>
                    </td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>{row.entered_by_name ?? "—"}</td>
                    <td>{row.days_waiting ?? "—"}</td>
                    <td>
                      {row.source === "auto_tax" ? (
                        <span className="muted">Follows the Meta Ads row</span>
                      ) : (
                        <form className="inline-form" action={sendExpenseBack}>
                          <CsrfField />
                          <input type="hidden" name="expense_id" value={row.id} />
                          <input type="hidden" name="back" value="/expenses/approval" />
                          <input name="reason" placeholder="Reason" required />
                          <button type="submit">Send back</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {approvable.length > 0 ? (
          <p className="form-actions">
            <button form="approve-batch" type="submit">
              Approve selected
            </button>
          </p>
        ) : null}
      </section>

      <section id="drafts">
        <h2>Drafts</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th>Category</th>
                <th>Amount</th>
                <th>Source</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {drafts.length === 0 ? (
                <tr>
                  <td colSpan={6}>No drafts.</td>
                </tr>
              ) : (
                drafts.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/expenses/${row.id}`}>{row.expense_no}</Link>
                      {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{formatPktDate(row.expense_date)}</td>
                    <td>{row.category}</td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>
                      {expenseSourceLabel(row.source)}
                      {row.recurring_period ? ` · ${formatPktDate(row.recurring_period)}` : ""}
                    </td>
                    <td>
                      {row.source === "auto_tax" ? (
                        <span className="muted">Follows the Meta Ads row</span>
                      ) : (
                        <form action={submitDraft}>
                          <CsrfField />
                          <input type="hidden" name="expense_id" value={row.id} />
                          <input type="hidden" name="back" value="/expenses/approval" />
                          <button type="submit">Submit</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section id="duplicates">
        <h2>Possible duplicates</h2>
        <p className="muted">
          Same date, category, amount, and paid-to. Two real bills can look the same, so this is a
          list, not a block.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Category</th>
                <th>Paid to</th>
                <th>Amount</th>
                <th>Numbers</th>
              </tr>
            </thead>
            <tbody>
              {duplicates.length === 0 ? (
                <tr>
                  <td colSpan={5}>No possible duplicates.</td>
                </tr>
              ) : (
                duplicates.map((row) => (
                  <tr key={`${row.expense_date}-${row.category_name}-${row.amount}-${row.vendor}`}>
                    <td>{formatPktDate(row.expense_date)}</td>
                    <td>{row.category_name}</td>
                    <td>{row.vendor === "" ? "—" : row.vendor}</td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>
                      {row.expense_nos.join(", ")} · {row.rows_count}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section id="production-extra">
        <h2>Production extra, no lot</h2>
        <p className="muted">
          Approved production costs with no lot. They are operating expenses until a lot is linked.
          A cost with a lot is lot cost and stays out of these totals.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th>Category</th>
                <th>Paid to</th>
                <th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {productionExtra.length === 0 ? (
                <tr>
                  <td colSpan={5}>None.</td>
                </tr>
              ) : (
                productionExtra.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/expenses/${row.id}`}>{row.expense_no}</Link>
                    </td>
                    <td>{formatPktDate(row.expense_date)}</td>
                    <td>{row.category}</td>
                    <td>{row.vendor_name ?? "—"}</td>
                    <td>{formatPkr(row.signed_amount)}</td>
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
