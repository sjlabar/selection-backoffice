"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { ExchangeError, saveClassifiedExchange, saveCustomerOrder, saveNewExchange } from "@/lib/exchanges";
import { isOrderId } from "@/lib/order-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function all(formData: FormData, name: string): string[] {
  return formData.getAll(name).flatMap((value) => (typeof value === "string" && value.trim() !== "" ? [value.trim()] : []));
}

function go(path: string, values: Record<string, string | undefined>): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`${path}${qs ? `?${qs}` : ""}`);
}

function pktToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function qty(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) return 0;
  return Number(value);
}

export async function createExchange(formData: FormData): Promise<void> {
  let actorId: string;
  try {
    const session = await requireActor(formData, "edit_orders");
    actorId = session.id;
  } catch (err) {
    rethrowAuth(err);
    throw err;
  }

  const original = first(formData, "original_order_no");
  const returns = all(formData, "return_line_id").map((lineId) => ({
    lineId,
    qty: qty(first(formData, `return_qty_${lineId}`) || "1"),
    unitPrice: first(formData, `return_price_${lineId}`),
  }));

  try {
    const created = await saveNewExchange({
      originalOrderNo: original,
      reason: first(formData, "exchange_reason"),
      paymentMode: first(formData, "payment_mode"),
      courierCharge: first(formData, "courier_charge") || "0",
      returns,
      replacements: [
        {
          skuId: first(formData, "replacement_sku_id"),
          qty: qty(first(formData, "replacement_qty") || "1"),
          unitPrice: first(formData, "replacement_price"),
        },
      ],
      notes: first(formData, "notes"),
      actorId,
      orderDate: pktToday(),
    });
    redirect(`/orders/${created.id}`);
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ExchangeError ? err.message : "The exchange order was not saved.";
    go("/orders/exchange", { error: message, original });
  }
}

export async function createExtraOrder(formData: FormData): Promise<void> {
  let actorId: string;
  try {
    const session = await requireActor(formData, "edit_orders");
    actorId = session.id;
  } catch (err) {
    rethrowAuth(err);
    throw err;
  }
  const original = first(formData, "original_order_no");
  try {
    const created = await saveCustomerOrder({
      originalOrderNo: original,
      skuId: first(formData, "sku_id"),
      qty: qty(first(formData, "qty") || "1"),
      unitPrice: first(formData, "unit_price"),
      paymentMode: first(formData, "payment_mode"),
      actorId,
      orderDate: pktToday(),
    });
    redirect(`/orders/${created.id}`);
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ExchangeError ? err.message : "The new order was not saved.";
    go("/orders/exchange", { error: message, original });
  }
}

export async function classifyExchange(formData: FormData): Promise<void> {
  let actorId: string;
  try {
    const session = await requireActor(formData, "edit_orders");
    actorId = session.id;
  } catch (err) {
    rethrowAuth(err);
    throw err;
  }

  const orderId = first(formData, "order_id");
  if (!isOrderId(orderId)) go("/orders", { error: "Order was not found." });

  try {
    await saveClassifiedExchange({
      orderId,
      originalOrderNo: first(formData, "original_order_no"),
      reason: first(formData, "exchange_reason"),
      paymentMode: first(formData, "payment_mode"),
      courierCharge: first(formData, "courier_charge") || "0",
      returnedValue: first(formData, "returned_value") || "0",
      replacementValue: first(formData, "replacement_value") || "0",
      actorId,
    });
    go(`/orders/${orderId}`, { notice: "Exchange reason saved." });
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ExchangeError ? err.message : "The exchange reason was not saved.";
    go(`/orders/${orderId}`, { error: message });
  }
}
