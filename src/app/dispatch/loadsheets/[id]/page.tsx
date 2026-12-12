import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { getLoadsheet } from "@/lib/dispatch";
import { formatPktDateTime, formatPkr } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Loadsheet" };

export default async function LoadsheetPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let detail: Awaited<ReturnType<typeof getLoadsheet>> = null;
  let error: string | null = null;
  try {
    detail = await getLoadsheet(id);
  } catch (err) {
    error = safeDbError(err);
  }
  if (!error && !detail) notFound();

  const sheet = detail?.sheet;
  const parcels = detail?.parcels ?? [];

  return (
    <div className="stack loadsheet-print">
      <p className="no-print">
        <Link className="back-link" href="/dispatch#loadsheets">
          Dispatch
        </Link>
      </p>
      {error ? <p className="error">{error}</p> : null}
      {sheet ? (
        <>
          <header>
            <p className="eyebrow">Loadsheet</p>
            <h1>{sheet.loadsheet_no}</h1>
            <p className="muted">Use the browser print dialog. This page does not call a courier.</p>
          </header>
          <section className="panel">
            <dl className="kv">
              <dt>Courier</dt>
              <dd>{sheet.courier_name}</dd>
              <dt>Account</dt>
              <dd>
                {sheet.account_no
                  ? `${sheet.account_no}${sheet.account_name ? ` · ${sheet.account_name}` : ""}`
                  : "—"}
              </dd>
              <dt>Challan</dt>
              <dd>{sheet.courier_challan_no ?? "—"}</dd>
              {sheet.courier_slip_url ? (
                <>
                  <dt className="no-print">Courier slip</dt>
                  <dd className="no-print">
                    <a href={sheet.courier_slip_url}>Open the courier loadsheet</a>
                  </dd>
                </>
              ) : null}
              <dt>Status</dt>
              <dd>{sheet.status === "handed_over" ? "Handed over" : "Open"}</dd>
              <dt>Handed over to</dt>
              <dd>{sheet.handed_over_to ?? "—"}</dd>
              <dt>Pickup</dt>
              <dd>{sheet.pickup_at ? formatPktDateTime(sheet.pickup_at) : "—"}</dd>
            </dl>
          </section>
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
                    <div className="no-print">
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
        </>
      ) : null}
    </div>
  );
}
