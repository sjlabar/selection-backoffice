import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPktDateTime, formatPkr } from "@/lib/format";
import { agingBucket } from "@/lib/settlement-format";
import { listPendingParcels, type PendingParcel } from "@/lib/settlements";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "COD pending" };

const BUCKETS = ["0–10 days", "11–20 days", "21–30 days", "31+ days", "No date"];

export default async function PendingPaymentsPage() {
  let rows: PendingParcel[] = [];
  let error: string | null = null;
  try {
    rows = await listPendingParcels();
  } catch (err) {
    error = safeDbError(err);
  }

  const counts = new Map<string, { parcels: number; cod: number }>();
  for (const bucket of BUCKETS) counts.set(bucket, { parcels: 0, cod: 0 });
  for (const row of rows) {
    const bucket = agingBucket(row.days_waiting);
    const current = counts.get(bucket) ?? { parcels: 0, cod: 0 };
    current.parcels += 1;
    current.cod += Number(row.cod_amount);
    counts.set(bucket, current);
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/payments">Courier payments</Link>
      </p>
      <header>
        <p className="eyebrow">Payments</p>
        <h1>COD pending from courier</h1>
        <p className="lede">
          Delivered parcels with COD above zero and no live COD payment. Late after 10 days. The count
          starts at the delivery date. When that date is missing, it starts at the order date.
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <h2>Ageing</h2>
        <ul className="tile-list">
          {BUCKETS.map((bucket) => {
            const item = counts.get(bucket) ?? { parcels: 0, cod: 0 };
            return (
              <li key={bucket}>
                <span>{bucket}</span>
                <span className="count live">
                  {item.parcels} · {formatPkr(item.cod.toFixed(2))}
                </span>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>CN</th>
              <th>Orders</th>
              <th>Courier</th>
              <th>COD</th>
              <th>From</th>
              <th>Days</th>
              <th>Bucket</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7}>No delivered COD parcel is waiting on a courier payment.</td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.shipment_id}>
                  <td>{row.cn ?? "—"}</td>
                  <td>{row.order_nos.filter(Boolean).join(", ") || "—"}</td>
                  <td>{row.courier ?? "No courier"}</td>
                  <td>{formatPkr(row.cod_amount)}</td>
                  <td>
                    {row.aging_from_order_date
                      ? `Order ${row.order_date ? formatPktDate(row.order_date) : "—"}`
                      : row.delivered_at
                        ? formatPktDateTime(row.delivered_at)
                        : "—"}
                  </td>
                  <td>
                    {row.days_waiting ?? "—"}
                    {row.is_late ? <span className="badge warn"> Late</span> : null}
                  </td>
                  <td>{agingBucket(row.days_waiting)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
