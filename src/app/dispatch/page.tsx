import Link from "next/link";
import {
  bookShipment,
  buildLoadsheet,
  cancelApiParcel,
  confirmApiBooking,
  confirmHandDelivery,
  confirmHandover,
  generateCourierLoadsheet,
  reviewApiBooking,
  savePendingCn,
} from "@/app/dispatch/actions";
import { loadApiBookingPreview, type ApiBookMode, type ApiBookingPreview } from "@/lib/courier-booking";
import { cancelSupported, loadsheetSupported } from "@/lib/couriers/index";
import { safeDbError, withTransaction } from "@/lib/db";
import { getDispatchBoard, type DispatchBoard } from "@/lib/dispatch";
import { formatWaiting, shipmentStatusLabel } from "@/lib/dispatch-format";
import { formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { paymentModeLabel } from "@/lib/order-format";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Dispatch" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function DispatchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);
  const warn = one(params.warn);

  let board: DispatchBoard | null = null;
  let loadError: string | null = null;
  try {
    board = await getDispatchBoard();
  } catch (err) {
    loadError = safeDbError(err);
  }

  const apiConfirm = one(params.api) === "confirm";
  const apiOrders = one(params.orders)
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const apiAccount = one(params.account);
  const apiMode: ApiBookMode = one(params.mode) === "each" ? "each" : "one";
  let apiPreview: ApiBookingPreview | null = null;
  let apiPreviewError: string | null = null;
  if (apiConfirm && apiOrders.length > 0 && apiAccount) {
    try {
      const preview = await withTransaction((client) =>
        loadApiBookingPreview(client, apiOrders, apiAccount, apiMode),
      );
      if (preview.ok) apiPreview = preview.preview;
      else apiPreviewError = preview.error;
    } catch (err) {
      apiPreviewError = safeDbError(err);
    }
  }

  const exampleCount =
    (board?.bookable.filter((row) => isExampleText(row.notes)).length ?? 0) +
    (board?.booked.filter((row) => row.example).length ?? 0) +
    (board?.cnPending.filter((row) => row.example).length ?? 0);

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Dispatch</p>
          <h1>Book, loadsheet, handover</h1>
          <p className="lede">
            Type the CN, unless that account&apos;s booking API is on. Booking does not dispatch the
            order. The order becomes Dispatched when the loadsheet is handed to the courier, or
            when a hand delivery is handed over.{" "}
            <Link href="/dispatch/delivery">Mark delivered</Link> while tracking APIs are off.
            That handover posts a sale dispatch and blocks stock below zero unless a manager
            overrides it with a reason. Prepaid orders may go with CN baad mein. COD needs a CN first.
          </p>
        </div>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> Some of these orders were inserted by <code>pnpm db:seed</code>.
          Remove them with <code>pnpm db:purge-example</code> before a real import.
        </p>
      ) : null}

      {apiConfirm ? (
        <ApiConfirm
          error={apiPreviewError}
          preview={apiPreview}
          mode={apiMode}
          pieces={one(params.pieces) || "1"}
          weight={one(params.weight) || "500"}
        />
      ) : null}

      {warn === "cn_pattern" ? (
        <PatternWarning
          action={bookShipment}
          extra={{
            order_id: one(params.orders)
              .split(",")
              .map((id) => id.trim())
              .filter((id) => id.length > 0),
            delivery_method: one(params.delivery_method),
            courier_id: one(params.courier_id),
            courier_account_id: one(params.courier_account_id),
            cn: one(params.cn),
            hand_note: one(params.hand_note),
          }}
        />
      ) : null}
      {warn === "cn_pending_pattern" ? (
        <PatternWarning
          action={savePendingCn}
          extra={{
            shipment_id: one(params.shipment_id),
            courier_id: one(params.courier_id),
            cn: one(params.cn),
          }}
        />
      ) : null}

      <section className="panel" id="book">
        <h2>Book a parcel</h2>
        <p className="muted">
          Courier is picked from the list. There is no Other. The CN pattern is a warning, not a
          block. One parcel can hold sibling orders.
        </p>
        {board && board.bookable.length === 0 ? (
          <p className="muted">No confirmed orders are waiting for a CN.</p>
        ) : (
          <form className="form-grid" action={bookShipment}>
            <CsrfField />
            <fieldset>
              <legend>Orders</legend>
              <ul className="choice-list">
                {(board?.bookable ?? []).map((order) => (
                  <li key={order.id}>
                    <label>
                      <input
                        type="checkbox"
                        name="order_id"
                        value={order.id}
                        defaultChecked={one(params.orders)
                          .split(",")
                          .includes(order.id)}
                      />
                      <span>
                        <code>{order.order_no}</code>
                        {" · "}
                        {order.customer_name ?? "No name"}
                        {order.ship_city ? `, ${order.ship_city}` : ""}
                        {" · "}
                        {paymentModeLabel(order.payment_mode)}
                        {order.payment_mode === "cod" ? ` ${formatPkr(order.cod_amount)}` : ""}
                        {order.cancel_pending ? " · Cancel pending" : ""}
                        {isExampleText(order.notes) ? " · Example" : ""}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <fieldset>
              <legend>Delivery</legend>
              <label className="choice">
                <input
                  type="radio"
                  name="delivery_method"
                  value="courier"
                  defaultChecked={one(params.delivery_method) !== "hand_delivered"}
                />
                Courier
              </label>
              <label className="choice">
                <input
                  type="radio"
                  name="delivery_method"
                  value="hand_delivered"
                  defaultChecked={one(params.delivery_method) === "hand_delivered"}
                />
                Hand delivered
              </label>
            </fieldset>
            <label>
              Courier
              <select name="courier_id" defaultValue={one(params.courier_id)}>
                <option value="">Select</option>
                {(board?.couriers ?? []).map((courier) => (
                  <option key={courier.id} value={courier.id}>
                    {courier.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Account
              <select name="courier_account_id" defaultValue={one(params.courier_account_id)}>
                <option value="">None</option>
                {(board?.accounts ?? []).map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.courier_name} {account.account_no}
                    {account.account_name ? ` · ${account.account_name}` : ""}
                    {account.pickup_city ? ` · ${account.pickup_city}` : ""}
                    {account.booking_api_enabled ? " · API booking" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              CN
              <input
                name="cn"
                autoComplete="off"
                placeholder="Typed from the courier portal"
                defaultValue={one(params.cn)}
              />
            </label>
            <label className="choice">
              <input type="checkbox" name="cn_pending" value="1" defaultChecked={one(params.cn_pending) === "1"} />
              CN baad mein (prepaid orders only)
            </label>
            <label>
              Hand-delivery note
              <input
                name="hand_note"
                autoComplete="off"
                placeholder="Who delivered it"
                defaultValue={one(params.hand_note)}
              />
            </label>
            {(board?.accounts.some((account) => account.booking_api_enabled) ?? false) ? (
              <>
                <fieldset>
                  <legend>Book via API</legend>
                  <label className="choice">
                    <input type="radio" name="api_mode" value="one" defaultChecked />
                    One parcel for the selected orders
                  </label>
                  <label className="choice">
                    <input type="radio" name="api_mode" value="each" />
                    One CN each
                  </label>
                </fieldset>
                <label>
                  Pieces
                  <input name="pieces" inputMode="numeric" defaultValue="1" />
                </label>
                <label>
                  Weight (grams)
                  <input name="weight_grams" inputMode="numeric" defaultValue="500" />
                </label>
              </>
            ) : (
              <p className="muted">API booking is off. Type the CN. An owner or manager turns it on per account.</p>
            )}
            <div className="form-actions">
              <button type="submit">Save booking</button>
              {(board?.accounts.some((account) => account.booking_api_enabled) ?? false) ? (
                <button type="submit" formAction={reviewApiBooking}>
                  Book via API
                </button>
              ) : null}
            </div>
          </form>
        )}
      </section>

      <section className="panel" id="booked">
        <h2>Booked, not picked up</h2>
        <p className="muted">
          These parcels are still in the warehouse. Put courier parcels on one courier&apos;s
          loadsheet. Hand deliveries are handed over on their own.
        </p>
        {board && board.booked.length === 0 ? (
          <p className="muted">Nothing is booked and waiting.</p>
        ) : (
          <>
          <form action={buildLoadsheet}>
            <CsrfField />
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th></th>
                    <th>Orders</th>
                    <th>Courier / CN</th>
                    <th>Waiting</th>
                    <th>COD</th>
                  </tr>
                </thead>
                <tbody>
                  {(board?.booked ?? []).map((parcel) => (
                    <tr key={parcel.shipment_id}>
                      <td>
                        {parcel.delivery_method === "courier" ? (
                          <input type="checkbox" name="shipment_id" value={parcel.shipment_id} />
                        ) : null}
                      </td>
                      <td>
                        {parcel.order_nos.map((orderNo) => (
                          <div key={orderNo}>
                            <code>{orderNo}</code>
                          </div>
                        ))}
                        {parcel.example ? <span className="badge warn">Example</span> : null}
                      </td>
                      <td>
                        {parcel.delivery_method === "hand_delivered" ? (
                          <>
                            Hand delivery
                            <div className="muted">{parcel.hand_delivered_note}</div>
                          </>
                        ) : parcel.cn_pending ? (
                          `${parcel.courier ?? "Courier"} · CN pending`
                        ) : (
                          <>
                            {parcel.courier ?? "Courier"} {parcel.cn ?? ""}
                            {parcel.booking_source === "api" ? <div className="muted">API booking</div> : null}
                            {parcel.cn ? (
                              <div>
                                <Link href={`/dispatch/shipments/${parcel.shipment_id}/label`}>Label</Link>
                              </div>
                            ) : null}
                            {parcel.booking_source === "api" &&
                            parcel.courier_code &&
                            cancelSupported(parcel.courier_code, process.env) ? (
                              <button type="submit" form={`cancel-${parcel.shipment_id}`}>
                                Cancel API booking
                              </button>
                            ) : null}
                          </>
                        )}
                      </td>
                      <td>
                        {formatWaiting(parcel.waiting_seconds)}
                        <div className="muted">{formatPktDateTime(parcel.booked_at)}</div>
                      </td>
                      <td>{formatPkr(parcel.cod_amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="form-grid">
              <label>
                Put selected parcels on
                <select name="target" defaultValue="new">
                  <option value="new">A new loadsheet</option>
                  {(board?.openSheets ?? []).map((sheet) => (
                    <option key={sheet.id} value={sheet.id}>
                      {sheet.loadsheet_no} · {sheet.courier_name}
                      {sheet.account_no ? ` ${sheet.account_no}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Courier, for a new loadsheet
                <select name="courier_id" defaultValue="">
                  <option value="">Select</option>
                  {(board?.couriers ?? []).map((courier) => (
                    <option key={courier.id} value={courier.id}>
                      {courier.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Account, for a new loadsheet
                <select name="courier_account_id" defaultValue="">
                  <option value="">None</option>
                  {(board?.accounts ?? []).map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.courier_name} {account.account_no}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Courier challan #
                <input name="challan" autoComplete="off" placeholder="Optional" />
              </label>
              <div className="form-actions">
                <button type="submit">Add to loadsheet</button>
                {(board?.accounts.some(
                  (account) => account.booking_api_enabled && loadsheetSupported(account.courier_code, process.env),
                ) ?? false) ? (
                  <button type="submit" formAction={generateCourierLoadsheet}>
                    Generate courier loadsheet
                  </button>
                ) : null}
              </div>
            </div>
          </form>
          {(board?.booked ?? [])
            .filter(
              (parcel) =>
                parcel.booking_source === "api" &&
                parcel.courier_code &&
                cancelSupported(parcel.courier_code, process.env),
            )
            .map((parcel) => (
              <form key={parcel.shipment_id} id={`cancel-${parcel.shipment_id}`} action={cancelApiParcel}>
                <CsrfField />
                <input type="hidden" name="shipment_id" value={parcel.shipment_id} />
              </form>
            ))}
          </>
        )}
      </section>

      <section id="hand">
        <h2>Hand delivery</h2>
        {(board?.booked.filter((parcel) => parcel.delivery_method === "hand_delivered").length ??
          0) === 0 ? (
          <p className="muted">No hand delivery is waiting.</p>
        ) : (
          <div className="stack">
            {board?.booked
              .filter((parcel) => parcel.delivery_method === "hand_delivered")
              .map((parcel) => (
                <form key={parcel.shipment_id} className="panel inline-form" action={confirmHandDelivery}>
                  <CsrfField />
                  <input type="hidden" name="shipment_id" value={parcel.shipment_id} />
                  <p>
                    {parcel.order_nos.join(", ")} · {parcel.hand_delivered_note}
                  </p>
                  <label className="choice">
                    <input type="checkbox" name="negative_override" value="1" />
                    Allow stock below 0
                  </label>
                  <input
                    name="override_reason"
                    autoComplete="off"
                    placeholder="Override reason, if stock would go below 0"
                    aria-label="Override reason"
                  />
                  <button type="submit">Hand over. Order becomes Dispatched</button>
                </form>
              ))}
          </div>
        )}
      </section>

      <section id="loadsheets">
        <h2>Open loadsheets</h2>
        {board && board.openSheets.length === 0 ? (
          <p className="muted">No loadsheet is open.</p>
        ) : (
          <div className="stack">
            {(board?.openSheets ?? []).map((sheet) => (
              <article key={sheet.id} className="panel">
                <div className="section-head">
                  <h2>
                    {sheet.loadsheet_no} · {sheet.courier_name}
                    {sheet.account_no ? ` ${sheet.account_no}` : ""}
                  </h2>
                  <span>
                    <Link href={`/dispatch/loadsheets/${sheet.id}`}>Print</Link>
                    {sheet.courier_slip_url ? (
                      <>
                        {" · "}
                        <a href={sheet.courier_slip_url}>Courier slip</a>
                      </>
                    ) : null}
                  </span>
                </div>
                <ParcelTable parcels={board?.parcelsBySheet.get(sheet.id) ?? []} />
                <form className="form-grid" action={confirmHandover}>
                  <CsrfField />
                  <input type="hidden" name="loadsheet_id" value={sheet.id} />
                  <label>
                    Handed over to
                    <input name="handed_over_to" autoComplete="off" placeholder="Courier / rider" />
                  </label>
                  <label>
                    Pickup time
                    <input name="pickup_at" type="datetime-local" />
                  </label>
                  <label className="choice">
                    <input type="checkbox" name="negative_override" value="1" />
                    Allow stock below 0 (manager override)
                  </label>
                  <label>
                    Override reason
                    <input
                      name="override_reason"
                      autoComplete="off"
                      placeholder="Required only if stock would go below 0"
                    />
                  </label>
                  <div className="form-actions">
                    <button type="submit">Confirm handover. Orders become Dispatched</button>
                  </div>
                </form>
              </article>
            ))}
          </div>
        )}
      </section>

      <section>
        <h2>Handed over</h2>
        {board && board.handedOver.length === 0 ? (
          <p className="muted">No loadsheet has been handed over.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Loadsheet</th>
                  <th>Courier</th>
                  <th>Handed over to</th>
                  <th>Pickup</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(board?.handedOver ?? []).map((sheet) => (
                  <tr key={sheet.id}>
                    <td>
                      <code>{sheet.loadsheet_no}</code>
                    </td>
                    <td>
                      {sheet.courier_name}
                      {sheet.account_no ? ` ${sheet.account_no}` : ""}
                    </td>
                    <td>{sheet.handed_over_to ?? "—"}</td>
                    <td>{sheet.pickup_at ? formatPktDateTime(sheet.pickup_at) : "—"}</td>
                    <td>
                      <Link href={`/dispatch/loadsheets/${sheet.id}`}>Print</Link>
                      {sheet.courier_slip_url ? (
                        <>
                          {" · "}
                          <a href={sheet.courier_slip_url}>Courier slip</a>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" id="cn-pending">
        <h2>CN pending (prepaid)</h2>
        <p className="muted">
          Prepaid orders may already be Dispatched. Type the CN when it arrives. A duplicate CN for
          the same courier is rejected.
        </p>
        {board && board.cnPending.length === 0 ? (
          <p className="muted">No prepaid parcel is waiting for a CN.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Orders</th>
                  <th>Courier</th>
                  <th>Shipment</th>
                  <th>CN</th>
                </tr>
              </thead>
              <tbody>
                {(board?.cnPending ?? []).map((row) => (
                  <tr key={row.shipment_id}>
                    <td>
                      {row.order_nos.map((orderNo) => (
                        <div key={orderNo}>
                          <code>{orderNo}</code>
                        </div>
                      ))}
                      {row.example ? <span className="badge warn">Example</span> : null}
                    </td>
                    <td>{row.courier}</td>
                    <td>{shipmentStatusLabel(row.shipment_status)}</td>
                    <td>
                      <form className="inline-form" action={savePendingCn}>
                        <CsrfField />
                        <input type="hidden" name="shipment_id" value={row.shipment_id} />
                        <input type="hidden" name="courier_id" value={row.courier_id} />
                        <input name="cn" aria-label={`CN for ${row.order_nos.join(", ")}`} autoComplete="off" />
                        <button type="submit">Save CN</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="muted">
        Handover is stored under your name. A negative-stock override is allowed only if you can
        approve, and it is written to the audit log.
        Courier parcels use a loadsheet. A returned-by-courier flag does not put stock back.
      </p>
    </div>
  );
}

function ApiConfirm({
  preview,
  error,
  mode,
  pieces,
  weight,
}: {
  preview: ApiBookingPreview | null;
  error: string | null;
  mode: ApiBookMode;
  pieces: string;
  weight: string;
}) {
  return (
    <section className="panel" id="api-book">
      <h2>Confirm API booking</h2>
      {error ? <p className="error">{error}</p> : null}
      {preview ? (
        <form action={confirmApiBooking}>
          <CsrfField />
          <input type="hidden" name="courier_account_id" value={preview.accountId} />
          <input type="hidden" name="api_mode" value={mode} />
          <input type="hidden" name="pieces" value={pieces} />
          <input type="hidden" name="weight_grams" value={weight} />
          <p>
            {preview.courierName} {preview.accountNo}. {pieces} {pieces === "1" ? "piece" : "pieces"}, {weight} g.
            {mode === "each"
              ? " Each order is its own parcel. The COD sent is that order's COD (sale minus advance)."
              : " One parcel. The COD sent is the sum of these orders (sale minus advance)."}
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Consignee</th>
                  <th>Sale</th>
                  <th>Advance</th>
                  <th>COD</th>
                </tr>
              </thead>
              <tbody>
                {preview.orders.map((order) => (
                  <tr key={order.id}>
                    <td>
                      <code>{order.orderNo}</code>
                      <input type="hidden" name="order_id" value={order.id} />
                      <input type="hidden" name={`cod_${order.id}`} value={order.codAmount} />
                    </td>
                    <td>
                      {order.name}
                      <div className="muted">
                        {order.phone} · {order.city}
                      </div>
                    </td>
                    <td>{formatPkr(order.saleAmount)}</td>
                    <td>{formatPkr(order.advanceReceived)}</td>
                    <td>{formatPkr(order.codAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            <strong>
              {mode === "each"
                ? "COD to send: the amount on each row."
                : `COD to send: ${formatPkr(preview.totalCod)}`}
            </strong>
            {mode === "each" ? (
              <span className="muted"> Each row is booked on its own. A failed row stays unbooked.</span>
            ) : null}
          </p>
          {mode === "each" ? (
            <p className="muted">
              Total of those CODs: {formatPkr(preview.totalCod)}. That total is not sent as one amount.
            </p>
          ) : null}
          <div className="form-actions">
            <button type="submit">Confirm booking. Orders stay Confirmed</button>
            <Link href="/dispatch#book">Back</Link>
          </div>
        </form>
      ) : (
        <p>
          <Link href="/dispatch#book">Back to booking</Link>
        </p>
      )}
    </section>
  );
}

function PatternWarning({
  action,
  extra,
}: {
  action: (formData: FormData) => Promise<void>;
  extra: Record<string, string | string[]>;
}) {
  return (
    <form className="panel" action={action}>
      <CsrfField />
      <p>
        <strong>CN is courier ke format se match nahi karta, check kar lein.</strong> You can continue
        anyway. Formats change, and the check is only a warning.
      </p>
      <input type="hidden" name="cn_override" value="1" />
      {Object.entries(extra).map(([name, value]) => {
        const values = Array.isArray(value) ? value : [value];
        return values.map((item) =>
          item ? <input key={`${name}-${item}`} type="hidden" name={name} value={item} /> : null,
        );
      })}
      <div className="form-actions">
        <button type="submit">Continue anyway</button>
        <Link href="/dispatch">Cancel</Link>
      </div>
    </form>
  );
}

function ParcelTable({
  parcels,
}: {
  parcels: {
    shipment_id: string;
    cn: string | null;
    cn_pending: boolean;
    order_nos: string[];
    consignee: string | null;
    destination_city: string | null;
    pieces: number;
    weight_grams: number | null;
    cod_amount: string;
  }[];
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>CN</th>
            <th>Orders</th>
            <th>Consignee</th>
            <th>City</th>
            <th>Pieces</th>
            <th>Weight</th>
            <th>COD</th>
          </tr>
        </thead>
        <tbody>
          {parcels.length === 0 ? (
            <tr>
              <td colSpan={7}>No parcels on this loadsheet.</td>
            </tr>
          ) : (
            parcels.map((parcel) => (
              <tr key={parcel.shipment_id}>
                <td>
                  {parcel.cn_pending ? "CN pending" : (parcel.cn ?? "—")}
                  {parcel.cn ? (
                    <div>
                      <Link href={`/dispatch/shipments/${parcel.shipment_id}/label`}>Label</Link>
                    </div>
                  ) : null}
                </td>
                <td>{parcel.order_nos.join(", ")}</td>
                <td>{parcel.consignee ?? "—"}</td>
                <td>{parcel.destination_city ?? "—"}</td>
                <td>{parcel.pieces}</td>
                <td>{parcel.weight_grams === null ? "—" : `${parcel.weight_grams} g`}</td>
                <td>{formatPkr(parcel.cod_amount)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
