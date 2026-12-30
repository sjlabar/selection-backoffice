import Link from "next/link";
import { forbidden } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { formatPkr } from "@/lib/format";
import { listPnlGaps, loadPnlMonth, type PnlGap } from "@/lib/pnl";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import {
  REVENUE_BASIS,
  formatPktMonth,
  monthBounds,
  orderListHref,
  parsePnlMonth,
  shiftMonth,
  type PnlFigures,
  type PnlLineKey,
} from "@/lib/pnl-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Profit and loss" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function money(value: string | number): string {
  return formatPkr(value);
}

function change(current: string, previous: string): string {
  const delta = Number(current) - Number(previous);
  if (!Number.isFinite(delta) || delta === 0) return money(0);
  const formatted = money(delta);
  return delta > 0 ? `+${formatted}` : formatted;
}

type StatementLine = {
  label: string;
  key?: PnlLineKey;
  href?: string;
  strong?: boolean;
  note?: string;
};

function linesFor(month: string): StatementLine[] {
  const bounds = monthBounds(month);
  const expenses = `/expenses/monthly?month=${month}`;
  return [
    { label: "Retail sales, Shopify", key: "retail_shopify", href: orderListHref(bounds, { channel: "shopify" }) },
    { label: "Retail sales, WhatsApp", key: "retail_whatsapp", href: orderListHref(bounds, { channel: "whatsapp" }) },
    { label: "Retail sales, manual and other", key: "retail_manual_other", href: orderListHref(bounds) },
    { label: "Wholesale sales", key: "wholesale_sales", href: "/parties" },
    { label: "Less retail returns", key: "retail_returns", href: orderListHref(bounds, { status: "returned" }) },
    { label: "Less wholesale returns", key: "wholesale_returns", href: "/parties" },
    {
      label: "Cancelled (excluded from sales)",
      key: "cancelled_excluded",
      href: orderListHref(bounds, { status: "cancelled" }),
      note: "Not deducted. These orders never became sales.",
    },
    { label: "Exchange price difference", key: "exchange_difference" },
    { label: "Exchange courier charges collected", key: "exchange_courier_income" },
    { label: "Net sales", key: "net_sales", strong: true },
    { label: "Cost of goods sold", key: "cogs" },
    { label: "Gross profit", key: "gross_profit", strong: true },
    { label: "Courier charges", key: "courier_charges", href: "/payments", strong: true },
    { label: "Replacement warranty", key: "replacement_warranty" },
    { label: "From settlement deductions", key: "courier_settlement", href: "/payments" },
    { label: "Leopards non-COD expense", key: "courier_non_cod", href: expenses },
    { label: "Advertising", key: "advertising", href: expenses },
    { label: "Ads tax and charges", key: "ads_tax_charges", href: expenses },
    { label: "Staff", key: "staff", href: expenses },
    { label: "Premises and utilities", key: "premises_utilities", href: expenses },
    { label: "Packing material", key: "packing_material", href: expenses },
    { label: "Transport", key: "transport", href: expenses },
    { label: "Office and misc", key: "office_misc", href: expenses },
    { label: "Software", key: "software_subscriptions", href: expenses },
    { label: "Production extra", key: "production_extra", href: "/expenses/approval#production-extra" },
    { label: "Operating expenses", key: "operating_expenses", href: expenses, strong: true },
    {
      label: "Production lot cost (not deducted again)",
      key: "production_lot_cost",
      href: "/production",
      note: "Lot-linked production cost stays in the lot. It is not an operating expense.",
    },
    { label: "Net profit", key: "net_profit", strong: true },
  ];
}

function gapHrefLabel(kind: string): string {
  if (kind === "no_sku_cost") return "Missing SKU cost";
  if (kind === "delivered_not_settled") return "Delivered, not settled";
  if (kind === "unapproved_expense") return "Not yet approved";
  if (kind === "wholesale_unconfirmed") return "Wholesale not confirmed";
  if (kind === "old_business_excluded") return "Old business excluded";
  if (kind === "sale_amount_unknown") return "Sale amount unknown";
  if (kind === "exchange_reason_unknown") return "Exchange reason unknown";
  return kind;
}

export default async function PnlPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getSession();
  if (!session || !hasPermission(session.roles, "view_cost_and_profit")) forbidden();

  const params = await searchParams;
  const month = parsePnlMonth(one(params.month));
  const previousMonth = shiftMonth(month, -1);
  const bounds = monthBounds(month);

  let current: PnlFigures | null = null;
  let previous: PnlFigures | null = null;
  let gaps: PnlGap[] = [];
  let loadError: string | null = null;
  try {
    [current, previous, gaps] = await Promise.all([
      loadPnlMonth(month),
      loadPnlMonth(previousMonth),
      listPnlGaps(month),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const statement = linesFor(month);

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Reports</p>
        <h1>Profit and loss</h1>
        <p className="lede">{REVENUE_BASIS}</p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}

      <p className="banner">
        <strong>Example data.</strong> October 2026 is a complete synthetic month from{" "}
        <code>pnpm db:seed</code>. Remove it with <code>pnpm db:purge-example</code>.{" "}
        <Link href="/reports/pnl?month=2026-10">Open October 2026</Link>.
      </p>

      <section className="panel">
        <form className="filters" method="get" action="/reports/pnl">
          <label>
            Month
            <input name="month" type="month" defaultValue={month} />
          </label>
          <p className="form-actions">
            <button type="submit">Show</button>
            <Link href={`/reports/pnl/export?month=${month}`}>Download CSV</Link>
          </p>
        </form>
        <p className="muted">
          Compared with {formatPktMonth(previousMonth)}. Order links use the order date (
          {bounds.from} to {bounds.to}). Courier deductions use the statement date. Only approved
          expenses are included. Meta Ads and the SadaPay tax are separate lines.
        </p>
      </section>

      {current && previous ? (
        <section>
          <h2>
            {formatPktMonth(month)} and {formatPktMonth(previousMonth)}
          </h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Line</th>
                  <th className="num">{formatPktMonth(month)}</th>
                  <th className="num">{formatPktMonth(previousMonth)}</th>
                  <th className="num">Change</th>
                </tr>
              </thead>
              <tbody>
                {statement.map((line) => (
                  <tr key={line.label} className={line.strong ? "total" : undefined}>
                    <td>
                      {line.href ? <Link href={line.href}>{line.label}</Link> : line.label}
                      {line.note ? <span className="muted"> {line.note}</span> : null}
                    </td>
                    <td className="num">{line.key ? money(current[line.key]) : ""}</td>
                    <td className="num">{line.key ? money(previous[line.key]) : ""}</td>
                    <td className="num">{line.key ? change(current[line.key], previous[line.key]) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section>
        <h2>Data gaps</h2>
        <p className="muted">
          These rows are not in the profit figure, or the cost is missing, so the total is less sure.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Gap</th>
                <th>Detail</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {gaps.length === 0 ? (
                <tr>
                  <td colSpan={3}>No gaps recorded for this month.</td>
                </tr>
              ) : (
                gaps.map((gap) => (
                  <tr key={`${gap.kind}-${gap.href}-${gap.label}`}>
                    <td>{gapHrefLabel(gap.kind)}</td>
                    <td>
                      <Link href={gap.href}>{gap.label}</Link>
                    </td>
                    <td className="num">
                      {gap.amount ? money(gap.amount) : gap.units === 1 ? "1 unit" : gap.units ? `${gap.units} units` : "—"}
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
