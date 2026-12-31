import Link from "next/link";
import { markCourierReturnedAction, markDeliveredAction } from "@/app/dispatch/delivery/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError } from "@/lib/db";
import { listDeliveryParcels, type DeliveryParcel } from "@/lib/order-desk";
import { pktToday } from "@/lib/order-desk-format";
import { shipmentStatusLabel } from "@/lib/dispatch-format";
import { isExampleText } from "@/lib/format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Mark delivered" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function DeliveryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);

  let rows: DeliveryParcel[] = [];
  let loadError: string | null = null;
  try {
    rows = await listDeliveryParcels();
  } catch (err) {
    loadError = safeDbError(err);
  }

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href="/dispatch">
          Dispatch
        </Link>
      </p>
      <header>
        <p className="eyebrow">Dispatch</p>
        <h1>Mark delivered</h1>
        <p className="lede">
          Courier tracking APIs are off, so mark dispatched parcels by hand. About a day of parcels
          can be ticked together. The delivery date is the date P&amp;L counts the sale. Returned
          by courier only sets the flag. The warehouse scan still sets Returned.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {rows.length === 0 ? (
        <p className="muted">No dispatched courier parcels are waiting.</p>
      ) : (
        <form className="stack">
          <CsrfField />
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th></th>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Courier / CN</th>
                  <th>Shipment</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={`${row.shipment_id}-${row.order_id}`}>
                    <td>
                      <input type="checkbox" name="shipment_id" value={row.shipment_id} />
                    </td>
                    <td>
                      <Link href={`/orders/${row.order_id}`}>
                        <code>{row.order_no}</code>
                      </Link>
                      {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                      {row.courier_returned ? <span className="badge warn"> RC</span> : null}
                    </td>
                    <td>{row.customer_name ?? "—"}</td>
                    <td>
                      {row.courier_name ?? "Courier"} {row.cn ?? ""}
                    </td>
                    <td>{shipmentStatusLabel(row.shipment_status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="form-grid panel">
            <label>
              Delivery date
              <input type="date" name="delivered_on" defaultValue={pktToday()} required />
            </label>
            <div className="form-actions">
              <button type="submit" formAction={markDeliveredAction}>
                Mark selected delivered
              </button>
              <button type="submit" formAction={markCourierReturnedAction}>
                Flag selected returned by courier
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
