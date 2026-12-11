import Link from "next/link";
import { createExpense, createRecurringTemplate, generateDrafts, saveMetaSpend, stopTemplate } from "@/app/expenses/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import {
  listExpenseCategories,
  listMoneyAccounts,
  listRecurringTemplates,
  sadapayTaxRate,
  type ExpenseCategoryOption,
  type MoneyAccountOption,
  type RecurringTemplateRow,
} from "@/lib/expenses";
import { listLotOptions, type LotOption } from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "New expense" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewExpensePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let categories: ExpenseCategoryOption[] = [];
  let accounts: MoneyAccountOption[] = [];
  let templates: RecurringTemplateRow[] = [];
  let lots: LotOption[] = [];
  let taxRate = "0.09";
  let loadError: string | null = null;
  try {
    [categories, accounts, templates, taxRate, lots] = await Promise.all([
      listExpenseCategories(true),
      listMoneyAccounts(),
      listRecurringTemplates(),
      sadapayTaxRate(),
      listLotOptions(),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const pickable = categories.filter((category) => !category.is_auto_only);
  const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit" }).format(
    new Date(),
  );

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/expenses">Expenses</Link>
      </p>
      <header>
        <p className="eyebrow">Expenses</p>
        <h1>New expense</h1>
        <p className="lede">
          Pick one of the 16 category names, the amount, and the account it was paid from. Save a
          draft or submit it. An owner or a manager approves it. The approver is a different person,
          unless they are the owner.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}

      <section className="panel">
        <h2>Entry</h2>
        <form className="form-grid" action={createExpense}>
          <CsrfField />
          <p>
            <label htmlFor="expense_date">Date</label>
            <input id="expense_date" name="expense_date" type="date" required />
          </p>
          <p>
            <label htmlFor="category_code">Category</label>
            <select id="category_code" name="category_code" required defaultValue="MISC">
              {pickable.map((category) => (
                <option key={category.code} value={category.code}>
                  {category.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="amount">Amount (PKR)</label>
            <input id="amount" name="amount" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="paid_from_code">Paid from</label>
            <select id="paid_from_code" name="paid_from_code" defaultValue="CASH">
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
            <input id="vendor_name" name="vendor_name" />
          </p>
          <p>
            <label htmlFor="payment_reference">Cheque or IBFT reference</label>
            <input id="payment_reference" name="payment_reference" />
          </p>
          <p>
            <label htmlFor="description">Description</label>
            <input id="description" name="description" />
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p>
            <label htmlFor="production_lot_id">Production lot</label>
            <select id="production_lot_id" name="production_lot_id" defaultValue="">
              <option value="">No lot</option>
              {lots.map((lot) => (
                <option key={lot.id} value={lot.id}>
                  {lot.lot_no} {lot.design_name}
                </option>
              ))}
            </select>
          </p>
          <p className="muted">
            A lot id is only for Production/Stitching extra and Printing extra. With a lot, the
            amount is lot cost, not an operating expense. With no lot, it is production extra.
            Personal spending from a business account uses Misc. This is saved under your name.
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

      <section className="panel">
        <h2>Meta daily spend</h2>
        <p className="muted">
          A typed number for one day. It is submitted for approval and creates a SadaPay tax row at{" "}
          {taxRate} of the amount. The tax follows this row. The Meta Marketing API is not called.
        </p>
        <form className="form-grid" action={saveMetaSpend}>
          <CsrfField />
          <p>
            <label htmlFor="spend_date">Date</label>
            <input id="spend_date" name="spend_date" type="date" required />
          </p>
          <p>
            <label htmlFor="ad_account_id">Ad account</label>
            <input id="ad_account_id" name="ad_account_id" placeholder="Optional" />
          </p>
          <p>
            <label htmlFor="meta_amount">Spend (PKR)</label>
            <input id="meta_amount" name="amount" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="meta_notes">Notes</label>
            <input id="meta_notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit">Save for approval</button>
          </p>
        </form>
      </section>

      <section className="panel">
        <h2>Recurring templates</h2>
        <p className="muted">
          Rent and salary start here. Generating a month creates drafts. Each draft still needs
          approval. A second generate for the same month does nothing.
        </p>
        <form className="form-grid" action={createRecurringTemplate}>
          <CsrfField />
          <p>
            <label htmlFor="template_name">Name</label>
            <input id="template_name" name="name" required />
          </p>
          <p>
            <label htmlFor="template_category">Category</label>
            <select id="template_category" name="category_code" required defaultValue="RENT">
              {pickable.map((category) => (
                <option key={category.code} value={category.code}>
                  {category.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="template_amount">Default amount</label>
            <input id="template_amount" name="amount" inputMode="decimal" />
          </p>
          <p>
            <label htmlFor="template_paid_from">Paid from</label>
            <select id="template_paid_from" name="paid_from_code" defaultValue="BANK">
              <option value="">Not chosen yet</option>
              {accounts.map((account) => (
                <option key={account.code} value={account.code}>
                  {account.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="template_vendor">Paid to</label>
            <input id="template_vendor" name="vendor_name" />
          </p>
          <p>
            <label htmlFor="due_day">Due day</label>
            <input id="due_day" name="due_day" inputMode="numeric" placeholder="1–28" />
          </p>
          <p>
            <label htmlFor="start_month">Start month</label>
            <input id="start_month" name="start_month" type="month" required defaultValue={month} />
          </p>
          <p className="form-actions">
            <button type="submit">Save template</button>
          </p>
        </form>
        <form className="inline-form" action={generateDrafts}>
          <CsrfField />
          <label>
            Month
            <input name="month" type="month" required defaultValue={month} />
          </label>
          <button type="submit">Generate drafts</button>
        </form>
        {templates.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Category</th>
                  <th>Amount</th>
                  <th>Paid from</th>
                  <th>Due</th>
                  <th>From</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {templates.map((template) => (
                  <tr key={template.id}>
                    <td>
                      {template.name}
                      {isExampleText(template.name) ? <span className="badge warn"> Example</span> : null}
                      {template.is_active ? null : <span className="badge"> Stopped</span>}
                    </td>
                    <td>{template.category_name}</td>
                    <td>{template.default_amount ? formatPkr(template.default_amount) : "—"}</td>
                    <td>{template.paid_from_name ?? "—"}</td>
                    <td>{template.due_day ?? "—"}</td>
                    <td>{formatPktDate(template.start_month)}</td>
                    <td>
                      {template.is_active ? (
                        <form action={stopTemplate}>
                          <CsrfField />
                          <input type="hidden" name="template_id" value={template.id} />
                          <button type="submit">Stop</button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No templates yet.</p>
        )}
      </section>
    </div>
  );
}
