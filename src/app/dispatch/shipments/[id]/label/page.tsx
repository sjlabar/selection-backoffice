import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { getShipmentLabel } from "@/lib/dispatch";
import { formatPktDateTime, formatPkr } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Airway bill" };

export default async function ShipmentLabelPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let label: Awaited<ReturnType<typeof getShipmentLabel>> = null;
  let error: string | null = null;
  try {
    label = await getShipmentLabel(id);
  } catch (err) {
    error = safeDbError(err);
  }
  if (!error && !label) notFound();

  return (
    <div className="stack loadsheet-print">
      <p className="no-print">
        <Link className="back-link" href="/dispatch#booked">
          Dispatch
        </Link>
      </p>
      {error ? <p className="error">{error}</p> : null}
      {label ? (
        <>
          <header>
            <p className="eyebrow">Airway bill</p>
            <h1>{label.cn}</h1>
            <p className="muted">
              Printed from this order. Booking does not dispatch it.
              {label.label_url ? " The courier also returned a label." : ""}
            </p>
          </header>
          {label.label_url ? (
            <p className="no-print">
              <a href={label.label_url}>Open the courier label</a>
            </p>
          ) : null}
          <section className="panel">
            <dl className="kv">
              <dt>Courier</dt>
              <dd>
                {label.courier_name}
                {label.account_no ? ` ${label.account_no}` : ""}
              </dd>
              <dt>CN</dt>
              <dd>{label.cn}</dd>
              <dt>Orders</dt>
              <dd>{label.order_nos.join(", ") || "—"}</dd>
              <dt>Consignee</dt>
              <dd>{label.consignee ?? "—"}</dd>
              <dt>Phone</dt>
              <dd>{label.phone ?? "—"}</dd>
              <dt>Address</dt>
              <dd>{label.address ?? "—"}</dd>
              <dt>City</dt>
              <dd>{label.destination_city ?? "—"}</dd>
              <dt>Pieces</dt>
              <dd>{label.pieces}</dd>
              <dt>Weight</dt>
              <dd>{label.weight_grams === null ? "—" : `${label.weight_grams} g`}</dd>
              <dt>COD</dt>
              <dd>{formatPkr(label.cod_amount)}</dd>
              <dt>Booked</dt>
              <dd>{formatPktDateTime(label.booked_at)}</dd>
            </dl>
          </section>
        </>
      ) : null}
    </div>
  );
}
