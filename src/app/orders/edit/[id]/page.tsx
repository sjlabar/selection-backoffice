import Link from "next/link";
import { notFound } from "next/navigation";
import { saveManualCorrection } from "@/app/orders/manual-actions";
import { ManualOrderForm } from "@/app/orders/manual-order-form";
import { safeDbError } from "@/lib/db";
import {
  listOrderEditLines,
  listSkusForEdit,
  orderHasActiveShipment,
  type PickerSku,
} from "@/lib/order-desk";
import { isOrderId } from "@/lib/order-format";
import { getOrderDetail } from "@/lib/orders";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Correct order" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function EditManualOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();
  const query = await searchParams;
  const error = one(query.error);

  let detail: Awaited<ReturnType<typeof getOrderDetail>> = null;
  let skus: PickerSku[] = [];
  let lines: { skuId: string; qty: string; price: string; discount: string }[] = [];
  let booked = false;
  let loadError: string | null = null;
  try {
    detail = await getOrderDetail(id, false);
    skus = await listSkusForEdit(id);
    booked = await orderHasActiveShipment(id);
    lines = (await listOrderEditLines(id)).map((line) => ({
      skuId: line.sku_id,
      qty: String(line.qty),
      price: line.unit_price,
      discount: line.line_discount,
    }));
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !detail) notFound();

  const order = detail?.order;
  const session = await getSession().catch(() => null);
  const canEdit =
    Boolean(order) &&
    order?.channel !== "shopify" &&
    !order?.exchange_reason &&
    (order?.status === "placed" || order?.status === "confirmed") &&
    !booked;

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href={`/orders/${id}`}>
          Order
        </Link>
      </p>
      <header>
        <p className="eyebrow">Orders</p>
        <h1>Correct {order?.order_no ?? "order"}</h1>
        <p className="lede">
          A manual order can be corrected while it is Placed or Confirmed and not yet booked.
          Shopify order fields stay read-only.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {!canEdit ? (
        <p className="error">This order cannot be corrected here.</p>
      ) : session && order ? (
        <ManualOrderForm
          action={saveManualCorrection}
          csrfToken={session.csrfToken}
          submitKey={id}
          orderId={id}
          skus={skus}
          customerHint={null}
          mode="edit"
          defaults={{
            channel: order.channel,
            phone: order.customer_phone ?? "",
            name: order.customer_name ?? "",
            city: order.customer_city ?? "",
            address: order.customer_address ?? "",
            paymentMode: order.payment_mode,
            advance: order.advance_received,
            discount: order.discount_amount,
            notes: order.notes ?? "",
            externalRef: order.external_ref ?? "",
            lines,
          }}
        />
      ) : null}
    </div>
  );
}
