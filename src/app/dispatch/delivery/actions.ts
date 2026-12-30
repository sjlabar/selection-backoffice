"use server";

import { redirect } from "next/navigation";
import { requireActor, rethrowAuth } from "@/lib/guard";
import { orderWriteError } from "@/lib/order-desk-format";
import { markParcelsCourierReturned, markParcelsDelivered } from "@/lib/order-desk";
import { isOrderId } from "@/lib/order-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function ids(formData: FormData): string[] {
  return formData
    .getAll("shipment_id")
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => isOrderId(value));
}

function go(values: Record<string, string | undefined>): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/dispatch/delivery${qs ? `?${qs}` : ""}`);
}

export async function markDeliveredAction(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "book_dispatch");
  const shipmentIds = ids(formData);
  const deliveredOn = first(formData, "delivered_on");
  if (shipmentIds.length === 0) go({ error: "Pick at least one parcel." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveredOn)) go({ error: "The delivery date is YYYY-MM-DD." });
  try {
    const result = await markParcelsDelivered(shipmentIds, deliveredOn, session.id);
    if (result.errors.length > 0 && result.applied === 0 && result.unchanged === 0) {
      go({ error: result.errors[0] });
    }
    const parts = [`Marked ${result.applied} delivered.`];
    if (result.unchanged > 0) parts.push(`${result.unchanged} already delivered.`);
    if (result.errors.length > 0) parts.push(result.errors.join(" "));
    go({ notice: parts.join(" ") });
  } catch (err) {
    rethrowAuth(err);
    go({ error: orderWriteError(err) });
  }
}

export async function markCourierReturnedAction(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "book_dispatch");
  const shipmentIds = ids(formData);
  if (shipmentIds.length === 0) go({ error: "Pick at least one parcel." });
  try {
    const result = await markParcelsCourierReturned(shipmentIds, session.id);
    if (result.errors.length > 0 && result.applied === 0 && result.unchanged === 0) {
      go({ error: result.errors[0] });
    }
    const parts = [`Flagged ${result.applied} as returned by the courier.`];
    if (result.unchanged > 0) parts.push(`${result.unchanged} already flagged.`);
    if (result.errors.length > 0) parts.push(result.errors.join(" "));
    parts.push("The order stays Dispatched until the warehouse scan.");
    go({ notice: parts.join(" ") });
  } catch (err) {
    rethrowAuth(err);
    go({ error: orderWriteError(err) });
  }
}
