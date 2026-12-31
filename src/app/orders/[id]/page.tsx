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
import { shipmentStatusLabel } from "@/lib/dispatch-format";
import { omitCostFields } from "@/lib/cost-view";
import { getOrderDetail } from "@/lib/orders";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { listOrderReturnLines, type OrderReturnLine } from "@/lib/returns";
import { returnKindLabel, returnReasonLabel } from "@/lib/returns-format";
import { listOrderEdits, listOrderHistoryWithActor, orderHasActiveShipment } from "@/lib/order-desk";
import { OrderActionsPanel } from "@/app/orders/[id]/order-actions-panel";
import { classifyExchange } from "@/app/orders/actions";
import { CsrfField } from "@/components/csrf-field";
import {
  STAFF_EXCHANGE_REASONS,
  exchangeReasonLabel,
} from "@/lib/exchange-format";
import { listLinkedReplacements, type LinkedReplacement } from "@/lib/exchanges";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Order" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function OrderDetailPage({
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
  const actionError = one(query.error);

  let detail: Awaited<ReturnType<typeof getOrderDetail>> = null;
  let returnLines: OrderReturnLine[] = [];
  let history: Awaited<ReturnType<typeof listOrderHistoryWithActor>> = [];
  let edits: Awaited<ReturnType<typeof listOrderEdits>> = [];
  let booked = false;
  let replacements: LinkedReplacement[] = [];
  let error: string | null = null;

  const session = await getSession().catch(() => null);
  const includeCost = session ? hasPermission(session.roles, "view_cost_and_profit") : false;
  const canEdit = session ? hasPermission(session.roles, "edit_orders") : false;

  try {
    detail = await getOrderDetail(id, includeCost);
    if (detail) {
      detail = { ...detail, lines: detail.lines.map((line) => omitCostFields(line, includeCost)) };
      returnLines = await listOrderReturnLines(id);
      history = await listOrderHistoryWithActor(id);
      edits = await listOrderEdits(id);
      booked = await orderHasActiveShipment(id);
      replacements = await listLinkedReplacements(id);
    }
  } catch (err) {
    error = safeDbError(err);
  }

  if (!error && !detail) notFound();

  const order = detail?.order;
  const lines = (detail?.lines ?? []).filter((line) => !line.removed_at);
  const shipment = detail?.shipment ?? null;

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href="/orders">
          Orders
        </Link>
      </p>

      {error ? <p className="error">{error}</p> : null}
      {actionError ? <p className="error">{actionError}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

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
              {order.exchange_reason ? (
                <span className={order.exchange_reason === "unknown" ? "badge warn" : "badge"}>
                  {exchangeReasonLabel(order.exchange_reason)}
                </span>
              ) : null}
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
              Shopify order detail is a working copy. Customer, lines, and amounts stay read-only
              and marked Shopify. This screen does not sync. Fulfilment stays in this app.
              {order.shopify_status_raw ? ` Shopify status: ${order.shopify_status_raw}.` : ""}
            </p>
          ) : null}

          <OrderActionsPanel
            orderId={order.id}
            channel={order.channel}
            status={order.status}
            cancelPending={order.cancel_pending}
            booked={booked}
            canEdit={canEdit}
            exchange={Boolean(order.exchange_reason)}
          />

          <section className="panel">
            <h2>Customer</h2>
            <dl className="kv">
              <dt>Name</dt>
              <dd>
                {order.customer_name ?? "—"}
                {order.channel === "shopify" ? <span className="badge"> Shopify</span> : null}
              </dd>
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
              {includeCost
                ? "Cost and profit are visible because you are the Owner."
                : "Cost and profit are not on this page. Only the Owner can see them."}{" "}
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
                    {includeCost ? <th>Cost</th> : null}
                    {includeCost ? <th>Profit</th> : null}
                    {includeCost ? <th>Margin</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {lines.length === 0 ? (
                    <tr>
                      <td colSpan={includeCost ? 8 : 5}>No lines.</td>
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
                        {includeCost ? <td>{formatPkr(line.unit_cost_snapshot ?? "")}</td> : null}
                        {includeCost ? <td>{formatPkr(line.line_profit ?? "")}</td> : null}
                        {includeCost ? <td>{line.margin_pct ? `${line.margin_pct}%` : "—"}</td> : null}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {order.exchange_reason || replacements.length > 0 ? (
            <section className="panel">
              <h2>Exchange</h2>
              {order.exchange_reason ? (
                <dl className="kv">
                  <dt>Reason</dt>
                  <dd>{exchangeReasonLabel(order.exchange_reason)}</dd>
                  <dt>Original order</dt>
                  <dd>
                    {order.original_order_id && order.original_order_no ? (
                      <Link href={`/orders/${order.original_order_id}`}>
                        <code>{order.original_order_no}</code>
                      </Link>
                    ) : (
                      order.original_order_no_raw ?? "Not linked yet"
                    )}
                  </dd>
                  <dt>Price difference</dt>
                  <dd>{order.exchange_price_difference ? formatPkr(order.exchange_price_difference) : "—"}</dd>
                  <dt>Courier charges collected</dt>
                  <dd>{formatPkr(order.exchange_courier_charge ?? "0")}</dd>
                  <dt>Owed back to customer</dt>
                  <dd>{formatPkr(order.exchange_amount_owed ?? "0")}</dd>
                </dl>
              ) : null}
              {replacements.length > 0 ? (
                <p>
                  Replacement{" "}
                  {replacements.map((row, index) => (
                    <span key={row.replacement_order_id}>
                      {index > 0 ? ", " : null}
                      <Link href={`/orders/${row.replacement_order_id}`}>
                        <code>{row.replacement_order_no}</code>
                      </Link>
                    </span>
                  ))}
                  . Receive the original parcel as an exchange and enter that replacement order.{" "}
                  <Link href={`/returns?order=${order.id}`}>Open returns</Link>
                </p>
              ) : null}
              {order.exchange_reason && canEdit ? (
                <form className="form-grid" action={classifyExchange}>
                  <CsrfField />
                  <input type="hidden" name="order_id" value={order.id} />
                  <label>
                    Original order
                    <input
                      name="original_order_no"
                      defaultValue={order.original_order_no ?? order.original_order_no_raw ?? ""}
                      placeholder="#11126 or M-9001"
                      autoComplete="off"
                      required
                    />
                  </label>
                  <fieldset>
                    <legend>Reason</legend>
                    {STAFF_EXCHANGE_REASONS.map((reason) => (
                      <label className="choice" key={reason}>
                        <input
                          type="radio"
                          name="exchange_reason"
                          value={reason}
                          required
                          defaultChecked={order.exchange_reason === reason}
                        />
                        {exchangeReasonLabel(reason)}
                      </label>
                    ))}
                  </fieldset>
                  <label>
                    Returned item value
                    <input name="returned_value" inputMode="decimal" defaultValue={order.exchange_returned_value ?? ""} />
                  </label>
                  <label>
                    Replacement value
                    <input name="replacement_value" inputMode="decimal" defaultValue={order.exchange_replacement_value ?? ""} />
                  </label>
                  <label>
                    Courier charges collected
                    <input name="courier_charge" inputMode="decimal" defaultValue={order.exchange_courier_charge ?? "0"} />
                  </label>
                  <label>
                    Payment
                    <select name="payment_mode" defaultValue={order.payment_mode}>
                      <option value="cod">COD</option>
                      <option value="bank_prepaid">Bank prepaid</option>
                    </select>
                  </label>
                  <button type="submit">Save exchange reason</button>
                </form>
              ) : null}
            </section>
          ) : canEdit ? (
            <p>
              <Link href={`/orders/exchange?original=${encodeURIComponent(order.order_no)}`}>Exchange this order</Link>
            </p>
          ) : null}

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
                    <th>By</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {history.length === 0 ? (
                    <tr>
                      <td colSpan={6}>No status history.</td>
                    </tr>
                  ) : (
                    history.map((row) => (
                      <tr key={row.id}>
                        <td>{formatPktDateTime(row.changed_at)}</td>
                        <td>{row.from_status ? statusLabel(row.from_status) : "—"}</td>
                        <td>{statusLabel(row.to_status)}</td>
                        <td>{changeSourceLabel(row.change_source)}</td>
                        <td>{row.changed_by_name ?? "—"}</td>
                        <td>{row.source_detail ?? "—"}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {edits.length > 0 ? (
            <section>
              <h2>Edits</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>By</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {edits.map((row) => (
                      <tr key={row.id}>
                        <td>{formatPktDateTime(row.changed_at)}</td>
                        <td>{row.changed_by_name ?? "—"}</td>
                        <td>{row.reason ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <section className="panel">
            <h2>Shipment</h2>
            {shipment ? (
              <dl className="kv">
                <dt>Method</dt>
                <dd>{shipment.delivery_method === "hand_delivered" ? "Hand delivered" : "Courier"}</dd>
                <dt>Courier</dt>
                <dd>{shipment.courier_name ?? "—"}</dd>
                <dt>CN</dt>
                <dd>
                  {shipment.cn_pending ? "CN pending" : (shipment.cn ?? "—")}
                  {shipment.cn_added_at ? ` · added ${formatPktDateTime(shipment.cn_added_at)}` : ""}
                </dd>
                <dt>Shipment</dt>
                <dd>{shipmentStatusLabel(shipment.status)}</dd>
                <dt>Booked</dt>
                <dd>{formatPktDateTime(shipment.booked_at)}</dd>
                <dt>Picked up</dt>
                <dd>{shipment.picked_up_at ? formatPktDateTime(shipment.picked_up_at) : "—"}</dd>
                <dt>Loadsheet</dt>
                <dd>
                  {shipment.loadsheet_no ? (
                    <code>{shipment.loadsheet_no}</code>
                  ) : (
                    "—"
                  )}
                </dd>
                {shipment.hand_delivered_note ? (
                  <>
                    <dt>Note</dt>
                    <dd>{shipment.hand_delivered_note}</dd>
                  </>
                ) : null}
                {shipment.returned_at ? (
                  <>
                    <dt>Returned at</dt>
                    <dd>{formatPktDateTime(shipment.returned_at)}</dd>
                  </>
                ) : null}
              </dl>
            ) : (
              <p className="muted">No shipment yet. Book it on Dispatch. Booking does not dispatch the order.</p>
            )}
            <p className="muted">
              Returned (courier) stays a flag until the warehouse scan sets the status to Returned.
            </p>
          </section>

          <section>
            <h2>Returns</h2>
            {returnLines.length === 0 ? (
              <p className="muted">
                No warehouse receipt yet.
                {order.courier_returned_at && order.status === "dispatched" ? (
                  <>
                    {" "}
                    <Link href={`/returns?order=${order.id}`}>Receive this parcel</Link>
                  </>
                ) : null}
              </p>
            ) : (
              <OrderReturns lines={returnLines} />
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

function OrderReturns({ lines }: { lines: OrderReturnLine[] }) {
  const receipts = new Map<string, OrderReturnLine[]>();
  for (const line of lines) {
    const group = receipts.get(line.receipt_id) ?? [];
    group.push(line);
    receipts.set(line.receipt_id, group);
  }

  return (
    <div className="stack">
      {[...receipts.entries()].map(([receiptId, group]) => {
        const header = group[0];
        if (!header) return null;
        return (
          <div key={receiptId} className="table-wrap">
            <table>
              <caption>
                <code>{header.receipt_no}</code>
                {" · "}
                {returnKindLabel(header.return_kind)}
                {" · "}
                {returnReasonLabel(header.return_reason)}
                {" · "}
                {formatPktDateTime(header.received_at)}
                {header.status_conflict ? (
                  <span className="badge warn">
                    {" "}
                    {header.status_conflict_note ?? "Needs review"}
                  </span>
                ) : null}
              </caption>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Sellable</th>
                  <th>Damaged</th>
                  <th>Missing</th>
                </tr>
              </thead>
              <tbody>
                {group.map((line, index) => (
                  <tr key={`${receiptId}-${index}`}>
                    <td>{line.sku_label ? <code>{line.sku_label}</code> : "—"}</td>
                    <td>{line.qty_sellable}</td>
                    <td>{line.qty_damaged}</td>
                    <td>{line.qty_missing}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}
