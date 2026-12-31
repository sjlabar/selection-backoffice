import Link from "next/link";
import { CsrfField } from "@/components/csrf-field";
import { cancelOrderAction, confirmOrderAction, setCancelPendingAction } from "@/app/orders/status-actions";

export function OrderActionsPanel({
  orderId,
  channel,
  status,
  cancelPending,
  booked,
  canEdit,
  exchange,
}: {
  orderId: string;
  channel: string;
  status: string;
  cancelPending: boolean;
  booked: boolean;
  canEdit: boolean;
  exchange: boolean;
}) {
  if (!canEdit) return null;

  const canConfirm = status === "placed";
  const canCancel = (status === "placed" || status === "confirmed") && !booked;
  const canFlag = status === "placed" || status === "confirmed" || status === "dispatched";
  const canCorrect = channel !== "shopify" && !exchange && (status === "placed" || status === "confirmed") && !booked;

  return (
    <section className="panel">
      <h2>Actions</h2>
      <p className="muted">
        {status === "placed" ? "Confirm so Dispatch can book. " : null}
        Cancel needs a reason and only works before dispatch.
        {channel === "shopify"
          ? " Shopify fields stay read-only. Cancelling here does not call Shopify. Cancel the order on Shopify too."
          : " A manual order can be corrected until it is booked."}
      </p>
      <div className="stack">
        {canConfirm ? (
          <form action={confirmOrderAction}>
            <CsrfField />
            <input type="hidden" name="order_id" value={orderId} />
            <button type="submit">Confirm</button>
          </form>
        ) : null}

        {canFlag ? (
          <form action={setCancelPendingAction} className="inline-form">
            <CsrfField />
            <input type="hidden" name="order_id" value={orderId} />
            <input type="hidden" name="cancel_pending" value={cancelPending ? "0" : "1"} />
            <button type="submit">{cancelPending ? "Clear cancel pending" : "Set cancel pending"}</button>
          </form>
        ) : null}

        {canCancel ? (
          <form action={cancelOrderAction} className="form-grid">
            <CsrfField />
            <input type="hidden" name="order_id" value={orderId} />
            <label>
              Cancel reason
              <input name="reason" required placeholder="Customer cancelled on WhatsApp" />
            </label>
            <button type="submit">Cancel order</button>
          </form>
        ) : null}

        {canCorrect ? (
          <p>
            <Link href={`/orders/edit/${orderId}`}>Correct this manual order</Link>
          </p>
        ) : null}

        {status === "dispatched" ? (
          <p>
            <Link href="/dispatch/delivery">Mark delivered or returned by courier</Link>
          </p>
        ) : null}
      </div>
    </section>
  );
}
