import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import {
  changeSourceLabel,
  channelLabel,
  isOrderId,
  paymentModeLabel,
  paymentStatusLabel,
  statusBadgeClass,
  statusLabel,
} from "@/lib/order-format";
import { getOrderDetail } from "@/lib/orders";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Order" };

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let detail: Awaited<ReturnType<typeof getOrderDetail>> = null;
  let error: string | null = null;

  try {
    detail = await getOrderDetail(id);
  } catch (err) {
    error = safeDbError(err);
  }

  if (!error && !detail) notFound();

  const order = detail?.order;
  const lines = detail?.lines ?? [];
  const history = detail?.history ?? [];

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href="/orders">
          Orders
        </Link>
      </p>

      {error ? <p className="error">{error}</p> : null}

      {order ? (
        <>
          <header>
            <p className="eyebrow">Order {order.order_no}</p>
            <h1>{order.order_no}</h1>
            <div className="header-badges">
              <span className={statusBadgeClass(order.status)}>{statusLabel(order.status)}</span>
              <span className="badge">{paymentStatusLabel(order.payment_status)}</span>
              <span className="badge">{channelLabel(order.channel)}</span>
              {order.channel === "shopify" ? <span className="badge">Shopify copy</span> : null}
              {isExampleText(order.notes) ? <span className="badge warn">Example</span> : null}
              {order.courier_returned_at ? (
                <span className="badge warn">
                  Returned (courier) {formatPktDateTime(order.courier_returned_at)}
                </span>
              ) : null}
              {order.cancel_pending ? <span className="badge warn">Cancel pending</span> : null}
              {order.is_old_business ? <span className="badge">Old business</span> : null}
            </div>
          </header>

          {isExampleText(order.notes) ? (
            <p className="banner">
              <strong>Example data.</strong> This order was inserted by <code>pnpm db:seed</code>.
              It is not a real Selection.pk order.
            </p>
          ) : null}

          {order.channel === "shopify" ? (
            <p className="muted">
              Shopify order detail is a working copy. This screen does not sync. Fulfilment stays
              in this app.
              {order.shopify_status_raw ? ` Shopify status: ${order.shopify_status_raw}.` : ""}
            </p>
          ) : null}

          <section className="panel">
            <h2>Customer</h2>
            <dl className="kv">
              <dt>Name</dt>
              <dd>{order.customer_name ?? "—"}</dd>
              <dt>Phone</dt>
              <dd>{order.customer_phone ?? "—"}</dd>
              <dt>City</dt>
              <dd>{order.customer_city ?? "—"}</dd>
              <dt>Address</dt>
              <dd>{order.customer_address ?? "—"}</dd>
              <dt>Date</dt>
              <dd>{formatPktDate(order.order_date)}</dd>
              {order.external_ref ? (
                <>
                  <dt>Message id</dt>
                  <dd>
                    <code>{order.external_ref}</code>
                  </dd>
                </>
              ) : null}
              {order.shopify_order_id ? (
                <>
                  <dt>Shopify id</dt>
                  <dd>{order.shopify_order_id}</dd>
                </>
              ) : null}
            </dl>
          </section>

          <section>
            <div className="section-head">
              <h2>Lines</h2>
            </div>
            <p className="muted">
              Cost and profit stay hidden until sign-in exists. Only the Owner is meant to see them.
              A line with no SKU stays on the review queue.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Product</th>
                    <th>Qty</th>
                    <th>Price</th>
                    <th>Discount</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.length === 0 ? (
                    <tr>
                      <td colSpan={5}>No lines.</td>
                    </tr>
                  ) : (
                    lines.map((line) => (
                      <tr key={line.id} className={line.removed_at ? "removed" : undefined}>
                        <td>
                          {line.sku_code ? (
                            <code>{line.sku_code}</code>
                          ) : (
                            <span>{line.sku_text_raw ?? "—"}</span>
                          )}
                          {line.needs_review ? <span className="badge warn"> SKU review</span> : null}
                          {line.removed_at ? <span className="badge"> Removed</span> : null}
                        </td>
                        <td>{line.product_title ?? "—"}</td>
                        <td>{line.qty}</td>
                        <td>{formatPkr(line.unit_price)}</td>
                        <td>{formatPkr(line.line_discount)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <h2>Amounts</h2>
            <dl className="kv">
              <dt>Sale</dt>
              <dd>{formatPkr(order.sale_amount)}</dd>
              <dt>Discount</dt>
              <dd>{formatPkr(order.discount_amount)}</dd>
              <dt>Advance</dt>
              <dd>{formatPkr(order.advance_received)}</dd>
              <dt>COD</dt>
              <dd>{formatPkr(order.cod_amount)}</dd>
              <dt>Payment mode</dt>
              <dd>{paymentModeLabel(order.payment_mode)}</dd>
            </dl>
            <p className="muted">COD is sale minus advance for COD, and zero for bank prepaid.</p>
          </section>

          <section>
            <h2>History</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>From</th>
                    <th>To</th>
                    <th>Source</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {history.length === 0 ? (
                    <tr>
                      <td colSpan={5}>No status history.</td>
                    </tr>
                  ) : (
                    history.map((row) => (
                      <tr key={row.id}>
                        <td>{formatPktDateTime(row.changed_at)}</td>
                        <td>{row.from_status ? statusLabel(row.from_status) : "—"}</td>
                        <td>{statusLabel(row.to_status)}</td>
                        <td>{changeSourceLabel(row.change_source)}</td>
                        <td>{row.source_detail ?? "—"}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <h2>Shipment, returns, payments</h2>
            <p className="muted">
              Courier, CN, return receipts, and courier payments are later steps. Returned
              (courier) stays a flag until the warehouse scan sets the status to Returned.
            </p>
          </section>
        </>
      ) : null}
    </div>
  );
}
