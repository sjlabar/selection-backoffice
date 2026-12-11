import Link from "next/link";
import { notFound } from "next/navigation";
import {
  approveSelected,
  attachReceipt,
  restoreSelectedExpense,
  reverseSelectedExpense,
  sendExpenseBack,
  submitDraft,
  updateExpense,
  voidSelectedExpense,
} from "@/app/expenses/actions";
import { safeDbError } from "@/lib/db";
import {
  expenseSourceLabel,
  expenseStatusClass,
  expenseStatusLabel,
  pnlGroupLabel,
} from "@/lib/expense-format";
import { formatPktDate, formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import {
  getExpense,
  listExpenseAttachments,
  listExpenseAudit,
  listExpenseCategories,
  listMoneyAccounts,
  type ExpenseAttachmentRow,
  type ExpenseAuditRow,
  type ExpenseCategoryOption,
  type ExpenseDetail,
  type MoneyAccountOption,
} from "@/lib/expenses";
import { listLotOptions, type LotOption } from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Expense" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function jsonText(value: unknown): string {
  if (value === null || value === undefined) return "—";
  return JSON.stringify(value);
}

export default async function ExpenseDetailPage({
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

  let expense: ExpenseDetail | null = null;
  let attachments: ExpenseAttachmentRow[] = [];
  let audit: ExpenseAuditRow[] = [];
  let categories: ExpenseCategoryOption[] = [];
  let accounts: MoneyAccountOption[] = [];
  let lots: LotOption[] = [];
  let loadError: string | null = null;
  try {
    expense = await getExpense(id);
    if (expense) {
      [attachments, audit, categories, accounts, lots] = await Promise.all([
        listExpenseAttachments(id),
        listExpenseAudit(id),
        listExpenseCategories(false),
        listMoneyAccounts(),
        listLotOptions(),
      ]);
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !expense) notFound();

  const editable = expense !== null && expense.status !== "voided" && expense.source !== "auto_tax";
  const pickable = categories.filter(
    (category) => !category.is_auto_only && (category.is_active || category.code === expense?.category_code),
  );

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/expenses">Expenses</Link>
        {" · "}
        <Link href="/expenses/approval">Approval queue</Link>
      </p>
      <header>
        <p className="eyebrow">Expenses</p>
        <h1>
          {expense?.expense_no ?? "Expense"}{" "}
          {expense ? (
            <span className={expenseStatusClass(expense.status)}>{expenseStatusLabel(expense.status)}</span>
          ) : null}
        </h1>
        {expense ? (
          <p className="lede">
            {formatPktDate(expense.expense_date)} · {expense.category_name} · {pnlGroupLabel(expense.pnl_group)} ·{" "}
            {formatPkr(expense.amount)} · {expenseSourceLabel(expense.source)}
          </p>
        ) : null}
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}
      {expense && (isExampleText(expense.notes) || isExampleText(expense.description)) ? (
        <p className="banner">
          <strong>Example data.</strong> This row is synthetic. Remove it with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      {expense ? (
        <section className="panel">
          <h2>Details</h2>
          <dl className="kv">
            <dt>Paid to</dt>
            <dd>{expense.vendor_name ?? "—"}</dd>
            <dt>Paid from</dt>
            <dd>{expense.paid_from_name ?? "—"}</dd>
            <dt>Reference</dt>
            <dd>{expense.payment_reference ?? "—"}</dd>
            <dt>Description</dt>
            <dd>{expense.description ?? "—"}</dd>
            <dt>Notes</dt>
            <dd>{expense.notes ?? "—"}</dd>
            <dt>Entered by</dt>
            <dd>{expense.entered_by_name ?? "—"}</dd>
            <dt>Production lot</dt>
            <dd>
              {expense.production_lot_id ? (
                <Link href={`/production/${expense.production_lot_id}`}>
                  {expense.production_lot_no ?? expense.production_lot_id}
                </Link>
              ) : (
                "—"
              )}
            </dd>
            <dt>Follows</dt>
            <dd>
              {expense.parent_expense_no ? (
                <Link href={`/expenses/${expense.parent_expense_id}`}>{expense.parent_expense_no}</Link>
              ) : (
                "—"
              )}
            </dd>
            <dt>Reverses</dt>
            <dd>
              {expense.reverses_expense_no ? (
                <Link href={`/expenses/${expense.reverses_expense_id}`}>{expense.reverses_expense_no}</Link>
              ) : (
                "—"
              )}
            </dd>
            <dt>Courier statement</dt>
            <dd>
              {expense.settlement_id ? <Link href={`/payments/${expense.settlement_id}`}>Statement</Link> : "—"}
            </dd>
          </dl>
          {expense.rejection_reason ? <p className="muted">Sent back: {expense.rejection_reason}</p> : null}
          {expense.void_reason ? <p className="muted">Void reason: {expense.void_reason}</p> : null}
          {expense.source === "auto_tax" ? (
            <p className="muted">This SadaPay tax row follows its Meta Ads expense. Edit that row instead.</p>
          ) : null}
        </section>
      ) : null}

      {expense && expense.status === "draft" && expense.source !== "auto_tax" ? (
        <section className="panel">
          <h2>Submit</h2>
          <form action={submitDraft}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <input type="hidden" name="back" value={`/expenses/${expense.id}`} />
            <p className="form-actions">
              <button type="submit">Submit for approval</button>
            </p>
          </form>
        </section>
      ) : null}

      {expense && expense.status === "submitted" && expense.source !== "auto_tax" ? (
        <section className="panel">
          <h2>Approval</h2>
          <p className="muted">This is saved under your name. Approval needs the Owner or a Manager.</p>
          <form action={approveSelected}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <p className="form-actions">
              <button type="submit">Approve</button>
            </p>
          </form>
          <form className="inline-form" action={sendExpenseBack}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <input type="hidden" name="back" value={`/expenses/${expense.id}`} />
            <input name="reason" placeholder="Reason" required />
            <button type="submit">Send back</button>
          </form>
        </section>
      ) : null}

      {editable && expense ? (
        <section className="panel">
          <h2>Edit</h2>
          <p className="muted">
            The number does not change. Editing an approved expense sends it back to submitted.
          </p>
          <form className="form-grid" action={updateExpense}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <p>
              <label htmlFor="expense_date">Date</label>
              <input id="expense_date" name="expense_date" type="date" required defaultValue={expense.expense_date} />
            </p>
            <p>
              <label htmlFor="category_code">Category</label>
              <select id="category_code" name="category_code" required defaultValue={expense.category_code}>
                {pickable.map((category) => (
                  <option key={category.code} value={category.code}>
                    {category.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="amount">Amount (PKR)</label>
              <input id="amount" name="amount" inputMode="decimal" required defaultValue={expense.amount} />
            </p>
            <p>
              <label htmlFor="paid_from_code">Paid from</label>
              <select id="paid_from_code" name="paid_from_code" defaultValue={expense.paid_from_code ?? ""}>
                <option value="">Not chosen yet</option>
                {accounts.map((account) => (
                  <option key={account.code} value={account.code}>
                    {account.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="vendor_name">Paid to</label>
              <input id="vendor_name" name="vendor_name" defaultValue={expense.vendor_name ?? ""} />
            </p>
            <p>
              <label htmlFor="payment_reference">Cheque or IBFT reference</label>
              <input id="payment_reference" name="payment_reference" defaultValue={expense.payment_reference ?? ""} />
            </p>
            <p>
              <label htmlFor="description">Description</label>
              <input id="description" name="description" defaultValue={expense.description ?? ""} />
            </p>
            <p>
              <label htmlFor="notes">Notes</label>
              <input id="notes" name="notes" defaultValue={expense.notes ?? ""} />
            </p>
            <p>
              <label htmlFor="production_lot_id">Production lot</label>
              <select id="production_lot_id" name="production_lot_id" defaultValue={expense.production_lot_id ?? ""}>
                <option value="">No lot</option>
                {lots.map((lot) => (
                  <option key={lot.id} value={lot.id}>
                    {lot.lot_no} {lot.design_name}
                  </option>
                ))}
              </select>
            </p>
            <p className="form-actions">
              <button type="submit">Save</button>
            </p>
          </form>
        </section>
      ) : null}

      {expense && expense.status === "approved" && expense.reverses_expense_id === null ? (
        <section className="panel">
          <h2>Reversal</h2>
          <p className="muted">
            A refund is a new row with the same positive amount. Once approved, it counts as minus.
            The original row stays.
          </p>
          <form className="form-grid" action={reverseSelectedExpense}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <p>
              <label htmlFor="reversal_date">Date</label>
              <input id="reversal_date" name="expense_date" type="date" required />
            </p>
            <p>
              <label htmlFor="reversal_reason">Reason</label>
              <input id="reversal_reason" name="reason" required />
            </p>
            <p className="form-actions">
              <button type="submit">Record reversal</button>
            </p>
          </form>
        </section>
      ) : null}

      {expense && expense.status !== "voided" && expense.source !== "auto_tax" ? (
        <section className="panel">
          <h2>Void</h2>
          <p className="muted">The row stays. A reason is required. A Meta Ads void also voids its tax row.</p>
          <form className="inline-form" action={voidSelectedExpense}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <input name="reason" placeholder="Reason" required />
            <button type="submit">Void</button>
          </form>
        </section>
      ) : null}

      {expense && expense.status === "voided" && expense.source !== "auto_tax" ? (
        <section className="panel">
          <h2>Restore</h2>
          <form action={restoreSelectedExpense}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <p className="form-actions">
              <button type="submit">Restore to submitted</button>
            </p>
          </form>
        </section>
      ) : null}

      {expense && expense.status !== "voided" ? (
        <section className="panel">
          <h2>Receipt</h2>
          <p className="muted">Metadata only. The file bytes are not stored.</p>
          <form className="form-grid" action={attachReceipt}>
            <CsrfField />
            <input type="hidden" name="expense_id" value={expense.id} />
            <p>
              <label htmlFor="file_name">File name</label>
              <input id="file_name" name="file_name" required />
            </p>
            <p>
              <label htmlFor="receipt_ref">Receipt ref</label>
              <input id="receipt_ref" name="receipt_ref" />
            </p>
            <p>
              <label htmlFor="mime_type">Type</label>
              <input id="mime_type" name="mime_type" placeholder="image/jpeg" />
            </p>
            <p className="form-actions">
              <button type="submit">Save receipt</button>
            </p>
          </form>
          {attachments.length > 0 ? (
            <ul>
              {attachments.map((row) => (
                <li key={row.id}>
                  {row.file_name}
                  {row.receipt_ref ? ` · ${row.receipt_ref}` : ""} · {formatPktDateTime(row.uploaded_at)}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      <section>
        <h2>History</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Action</th>
                <th>By</th>
                <th>Reason</th>
                <th>Before</th>
                <th>After</th>
              </tr>
            </thead>
            <tbody>
              {audit.length === 0 ? (
                <tr>
                  <td colSpan={6}>No history yet.</td>
                </tr>
              ) : (
                audit.map((row, index) => (
                  <tr key={`${row.changed_at.toISOString()}-${index}`}>
                    <td>{formatPktDateTime(row.changed_at)}</td>
                    <td>{row.action}</td>
                    <td>{row.changed_by_name ?? "—"}</td>
                    <td>{row.reason ?? "—"}</td>
                    <td>{jsonText(row.old_values)}</td>
                    <td>{jsonText(row.new_values)}</td>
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
