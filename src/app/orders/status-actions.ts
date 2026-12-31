"use server";

import { redirect } from "next/navigation";
import { requireActor, rethrowAuth } from "@/lib/guard";
import { orderWriteError } from "@/lib/order-desk-format";
import { cancelStaffOrder, confirmStaffOrder, setStaffCancelPending } from "@/lib/order-desk";
import { isOrderId } from "@/lib/order-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function go(path: string, values: Record<string, string | undefined>): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`${path}${qs ? `?${qs}` : ""}`);
}

export async function confirmOrderAction(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_orders");
  const id = first(formData, "order_id");
  if (!isOrderId(id)) go("/orders", { error: "That order was not found." });
  try {
    await confirmStaffOrder(id, session.id);
  } catch (err) {
    rethrowAuth(err);
    go(`/orders/${id}`, { error: orderWriteError(err) });
  }
  go(`/orders/${id}`, { notice: "Order confirmed. Booking can start on Dispatch." });
}

export async function cancelOrderAction(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_orders");
  const id = first(formData, "order_id");
  if (!isOrderId(id)) go("/orders", { error: "That order was not found." });
  const reason = first(formData, "reason");
  if (!reason) go(`/orders/${id}`, { error: "A cancel reason is required." });
  try {
    await cancelStaffOrder(id, reason, session.id);
  } catch (err) {
    rethrowAuth(err);
    go(`/orders/${id}`, { error: orderWriteError(err) });
  }
  go(`/orders/${id}`, {
    notice: "Order cancelled here. This does not cancel it on Shopify. Cancel it on Shopify too.",
  });
}

export async function setCancelPendingAction(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_orders");
  const id = first(formData, "order_id");
  if (!isOrderId(id)) go("/orders", { error: "That order was not found." });
  const pending = first(formData, "cancel_pending") === "1";
  try {
    await setStaffCancelPending(id, pending, session.id);
  } catch (err) {
    rethrowAuth(err);
    go(`/orders/${id}`, { error: orderWriteError(err) });
  }
  go(`/orders/${id}`, { notice: pending ? "Cancel pending set." : "Cancel pending cleared." });
}
