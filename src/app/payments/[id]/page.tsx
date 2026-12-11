import Link from "next/link";
import { notFound } from "next/navigation";
import { markStatementReceived, recordBankReceipt, recordNoncodExpense } from "@/app/payments/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import {
  bankCheckLabel,
  lineTypeLabel,
  matchLabel,
  settlementStatusLabel,
} from "@/lib/settlement-format";
import { listMoneyAccounts, linkedSettlementExpense, type LinkedExpenseRow, type MoneyAccountOption } from "@/lib/expenses";
import {
  getStatement,
  listAdjustments,
  listBankLinks,
  listStatementLines,
  type AdjustmentRow,
  type BankLinkRow,
  type StatementDetail,
  type StatementLineRow,
} from "@/lib/settlements";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Statement" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function StatementPage({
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

  let statement: StatementDetail | null = null;
  let lines: StatementLineRow[] = [];
  let adjustments: AdjustmentRow[] = [];
  let banks: BankLinkRow[] = [];
  let accounts: MoneyAccountOption[] = [];
  let noncodExpense: LinkedExpenseRow | null = null;
  let loadError: string | null = null;
  try {
    statement = await getStatement(id);
    if (statement) {
      [lines, adjustments, banks, accounts, noncodExpense] = await Promise.all([
        listStatementLines(id),
        listAdjustments(id),
        listBankLinks(id),
        listMoneyAccounts(),
        linkedSettlementExpense(id),
      ]);
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !statement) notFound();

  const linesNetMatch =
    statement !== null && Number(statement.computed_net) === Number(statement.net_payable);
  const canReceive = statement?.status === "imported" || statement?.status === "reconciled";
  const canLinkBank = statement?.bank_check !== "bank_matched";

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/payments">Courier payments</Link>
      </p>
      <header>
        <p className="eyebrow">Payments</p>
        <h1>
          {statement?.statement_ref ?? "Statement"}{" "}
          {statement ? (
            <span className="badge">{settlementStatusLabel(statement.status)}</span>
          ) : null}
        </h1>
        {statement ? (
          <p className="lede">
            {statement.courier} · {statement.account_no}
            {statement.account_name ? ` · ${statement.account_name}` : ""} ·{" "}
            {statement.statement_date ? formatPktDate(statement.statement_date) : "No statement date"} ·
            Bank: {bankCheckLabel(statement.bank_check)}
          </p>
        ) : null}
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}
      {statement && isExampleText(statement.notes) ? (
        <p className="banner">
          <strong>Example data.</strong> This statement is synthetic. Remove it with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      {statement ? (
        <section className="panel">
          <h2>Totals</h2>
          <dl className="kv">
            <dt>COD collected</dt>
            <dd>{formatPkr(statement.gross_cod)}</dd>
            <dt>Charges</dt>
            <dd>{formatPkr(statement.total_charges)}</dd>
            <dt>Taxes</dt>
            <dd>{formatPkr(statement.total_taxes)}</dd>
            <dt>Adjustments column</dt>
            <dd>{formatPkr(statement.total_adjustments)}</dd>
            <dt>Printed net</dt>
            <dd>{formatPkr(statement.net_payable)}</dd>
            <dt>Lines plus adjustments</dt>
            <dd>
              {formatPkr(statement.computed_net)}{" "}
              {linesNetMatch ? <span className="badge ok">OK</span> : <span className="badge warn">Differs</span>}
            </dd>
            <dt>Expected in the bank</dt>
            <dd>{formatPkr(statement.expected_bank)}</dd>
            <dt>Bank received</dt>
            <dd>{formatPkr(statement.bank_received)}</dd>
            <dt>Bank difference</dt>
            <dd>{formatPkr(statement.bank_difference)}</dd>
          </dl>
          <p className="muted">
            An adjustment stored outside the printed net, such as the M&P IBFT fee, makes “lines plus
            adjustments” differ from the printed net. The bank expects the printed net plus those
            adjustments, exactly.
          </p>
          {adjustments.length > 0 ? (
            <ul>
              {adjustments.map((row) => (
                <li key={`${row.component}-${row.amount}`}>
                  {row.component} {formatPkr(row.amount)}
                  {row.note ? ` · ${row.note}` : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No statement-level adjustments.</p>
          )}
        </section>
      ) : null}

      {statement && canReceive ? (
        <section className="panel">
          <h2>Mark received</h2>
          <p className="muted">
            The courier issued this payment. Matching COD orders become Remitted. A COD difference
            above PKR 1 stays pending. Prepaid orders stay paid.
          </p>
          <form action={markStatementReceived}>
            <CsrfField />
            <input type="hidden" name="settlement_id" value={statement.id} />
            <p className="form-actions">
              <button type="submit">Mark received</button>
            </p>
          </form>
        </section>
      ) : null}

      {statement && canLinkBank ? (
        <section className="panel">
          <h2>Bank receipt</h2>
          <p className="muted">
            Pick the money account the receipt arrived in. Any difference from the expected bank
            amount is flagged.
          </p>
          <form className="form-grid" action={recordBankReceipt}>
            <CsrfField />
            <input type="hidden" name="settlement_id" value={statement.id} />
            <p>
              <label htmlFor="money_account_id">Account</label>
              <select id="money_account_id" name="money_account_id" required defaultValue={accounts.find((account) => account.code === "BANK")?.id ?? ""}>
                <option value="">Pick an account</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="bank_name">Bank</label>
              <input id="bank_name" name="bank_name" required />
            </p>
            <p>
              <label htmlFor="received_date">Date</label>
              <input id="received_date" name="received_date" type="date" required />
            </p>
            <p>
              <label htmlFor="amount">Amount</label>
              <input id="amount" name="amount" inputMode="decimal" required />
            </p>
            <p>
              <label htmlFor="amount_applied">Applied to this statement</label>
              <input id="amount_applied" name="amount_applied" inputMode="decimal" placeholder="Same as amount" />
            </p>
            <p>
              <label htmlFor="bank_reference">Reference</label>
              <input id="bank_reference" name="bank_reference" />
            </p>
            <p>
              <label htmlFor="description">Description</label>
              <input id="description" name="description" />
            </p>
            <p className="form-actions">
              <button type="submit">Link receipt</button>
            </p>
          </form>
        </section>
      ) : null}

      {statement ? (
        <section className="panel">
          <h2>Courier charges as an expense</h2>
          {statement.account_type === "non_cod" ? (
            noncodExpense ? (
              <p>
                Already recorded as <Link href={`/expenses/${noncodExpense.id}`}>{noncodExpense.expense_no}</Link>{" "}
                ({noncodExpense.status}, {formatPkr(noncodExpense.amount)}).
              </p>
            ) : (
              <>
                <p className="muted">
                  This is the non-COD account. Its invoice can be an operating expense. It still needs
                  approval. COD statement charges are not entered here.
                </p>
                <form className="form-grid" action={recordNoncodExpense}>
                  <CsrfField />
                  <input type="hidden" name="settlement_id" value={statement.id} />
                  <p>
                    <label htmlFor="noncod_amount">Amount</label>
                    <input id="noncod_amount" name="amount" inputMode="decimal" required />
                  </p>
                  <p>
                    <label htmlFor="noncod_account">Paid from</label>
                    <select id="noncod_account" name="paid_from_code" defaultValue="BANK">
                      <option value="">Not chosen yet</option>
                      {accounts.map((account) => (
                        <option key={account.code} value={account.code}>
                          {account.name}
                        </option>
                      ))}
                    </select>
                  </p>
                  <p>
                    <label htmlFor="noncod_notes">Notes</label>
                    <input id="noncod_notes" name="notes" />
                  </p>
                  <p className="form-actions">
                    <button type="submit">Save as expense</button>
                  </p>
                </form>
              </>
            )
          ) : (
            <p className="muted">
              Charges on a COD statement stay in the courier payment. They are not an operating expense.
            </p>
          )}
        </section>
      ) : null}

      {banks.length > 0 ? (
        <section>
          <h2>Linked receipts</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Account</th>
                  <th>Bank</th>
                  <th>Amount</th>
                  <th>Applied</th>
                  <th>Reference</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {banks.map((row) => (
                  <tr key={`${row.bank_reference}-${row.received_date}-${row.amount}`}>
                    <td>{formatPktDate(row.received_date)}</td>
                    <td>{row.money_account_name ?? "—"}</td>
                    <td>{row.bank_name ?? "—"}</td>
                    <td>{formatPkr(row.amount)}</td>
                    <td>{formatPkr(row.amount_applied)}</td>
                    <td>{row.bank_reference ?? "—"}</td>
                    <td>{row.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section>
        <h2>Lines</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>CN</th>
                <th>Order</th>
                <th>Type</th>
                <th>COD on statement</th>
                <th>COD expected</th>
                <th>Charges</th>
                <th>Net</th>
                <th>Match</th>
              </tr>
            </thead>
            <tbody>
              {lines.length === 0 ? (
                <tr>
                  <td colSpan={8}>No lines on this statement.</td>
                </tr>
              ) : (
                lines.map((line) => (
                  <tr key={line.id}>
                    <td>
                      {line.cn_norm}
                      {line.is_void ? <span className="badge"> Void</span> : null}
                    </td>
                    <td>{line.order_nos.join(", ") || line.order_ref_raw || "—"}</td>
                    <td>{lineTypeLabel(line.line_type)}</td>
                    <td>{formatPkr(line.cod_collected)}</td>
                    <td>{line.expected_cod ? formatPkr(line.expected_cod) : "—"}</td>
                    <td>{formatPkr(line.charges)}</td>
                    <td>{formatPkr(line.net)}</td>
                    <td>
                      {matchLabel(line.match_status)}
                      {line.cod_mismatch ? <span className="badge warn"> COD differs</span> : null}
                      {line.match_status === "unmatched" ? <span className="badge warn"> Queue</span> : null}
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
