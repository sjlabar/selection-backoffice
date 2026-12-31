import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPktDate, isExampleText } from "@/lib/format";
import {
  ORDER_CHANNELS,
  ORDER_STATUSES,
  channelLabel,
  hasOrderListFilters,
  orderDatesReversed,
  parseOrderListFilters,
  paymentStatusLabel,
  statusBadgeClass,
  statusLabel,
} from "@/lib/order-format";
import { listOrders, type OrderListRow } from "@/lib/orders";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { exchangeReasonLabel } from "@/lib/exchange-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Orders" };

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = parseOrderListFilters(params);
  const filtered = hasOrderListFilters(filters);
  const datesReversed = orderDatesReversed(filters);
  // The list is one route, so a client navigation (Clear) would otherwise leave
  // the uncontrolled fields showing the previous filter.
  const formKey = [filters.q, filters.status, filters.channel, filters.from, filters.to].join("\0");

  let rows: OrderListRow[] = [];
  let truncated = false;
  let error: string | null = null;
  const session = await getSession().catch(() => null);
  const canEdit = session ? hasPermission(session.roles, "edit_orders") : false;

  try {
    const result = await listOrders(filters);
    rows = result.rows;
    truncated = result.truncated;
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount = rows.filter((row) => isExampleText(row.notes)).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Orders</p>
          <h1>Order list</h1>
          <p className="lede">
            One list for Shopify, WhatsApp, Instagram, Facebook, reseller, and manual orders. Six
            statuses. Remitted is a payment status. Cancel pending and returned by the courier are
            flags. Open an order to confirm, cancel, or correct it.{" "}
            <Link href="/orders/new">New manual order</Link>
          </p>
        </div>
        <p className="muted">
          {truncated ? `Latest ${rows.length} orders` : `${rows.length} orders`}
          {canEdit ? (
            <>
              {" · "}
              <Link href="/orders/exchange">Exchange</Link>
            </>
          ) : null}
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these orders were inserted by{" "}
          <code>pnpm db:seed</code>. They are not the order sheet. Remove them with{" "}
          <code>pnpm db:purge-example</code> before a real import.
        </p>
      ) : null}

      <section className="panel">
        <form key={formKey} className="filters" method="get" action="/orders">
          <label className="search">
            Search
            <input
              type="search"
              name="q"
              defaultValue={filters.q ?? ""}
              placeholder="Order #, phone, or CN"
              autoComplete="off"
            />
          </label>
          <label>
            Status
            <select name="status" defaultValue={filters.status ?? ""}>
              <option value="">All</option>
              {ORDER_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {statusLabel(status)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Channel
            <select name="channel" defaultValue={filters.channel ?? ""}>
              <option value="">All</option>
              {ORDER_CHANNELS.map((channel) => (
                <option key={channel} value={channel}>
                  {channelLabel(channel)}
                </option>
              ))}
            </select>
          </label>
          <label>
            From
            <input type="date" name="from" defaultValue={filters.from ?? ""} />
          </label>
          <label>
            To
            <input type="date" name="to" defaultValue={filters.to ?? ""} />
          </label>
          <div className="actions">
            <button type="submit">Apply</button>
            {filtered ? <Link href="/orders">Clear</Link> : null}
          </div>
        </form>
        {datesReversed ? <p className="muted">The start date is after the end date.</p> : null}
      </section>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Date</th>
              <th>Customer</th>
              <th>Channel</th>
              <th>Status</th>
              <th>Payment</th>
              <th>Flags</th>
              <th>Courier / CN</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={8}>
                  {error
                    ? "Orders could not be loaded."
                    : filtered
                      ? "No orders match these filters."
                      : "No orders yet. Run pnpm db:seed for example rows."}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id}>
                  <td>
                    <Link href={`/orders/${row.id}`}>
                      <code>{row.order_no}</code>
                    </Link>
                    {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                  </td>
                  <td>{formatPktDate(row.order_date)}</td>
                  <td>
                    <div>{row.customer_name ?? "—"}</div>
                    {row.customer_phone ? <div className="muted">{row.customer_phone}</div> : null}
                  </td>
                  <td>{channelLabel(row.channel)}</td>
                  <td>
                    <span className={statusBadgeClass(row.status)}>{statusLabel(row.status)}</span>
                  </td>
                  <td>{paymentStatusLabel(row.payment_status)}</td>
                  <td>
                    <span className="flag-list">
                      {row.courier_returned ? (
                        <span className="badge warn" title="Returned (courier)">
                          RC
                        </span>
                      ) : null}
                      {row.cancel_pending ? (
                        <span className="badge warn" title="Cancel pending">
                          CP
                        </span>
                      ) : null}
                      {row.is_old_business ? (
                        <span className="badge" title="Pre-19 Aug old business">
                          Old
                        </span>
                      ) : null}
                      {row.exchange_reason ? (
                        <span className={row.exchange_reason === "unknown" ? "badge warn" : "badge"} title={exchangeReasonLabel(row.exchange_reason)}>
                          EX
                        </span>
                      ) : null}
                    </span>
                  </td>
                  <td>{row.courier_cn ?? "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <p className="muted">
        Flags: RC is returned by the courier, and the order stays Dispatched until a warehouse scan.
        CP is cancel pending. Search matches the order number, the phone, and the CN.
      </p>
    </div>
  );
}
