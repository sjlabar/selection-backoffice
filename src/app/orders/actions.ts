"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { ExchangeError, saveClassifiedExchange, saveNewExchange } from "@/lib/exchanges";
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

  const addedLines = [];
  for (const index of [1, 2]) {
    const skuId = first(formData, `added_sku_${index}`);
    if (skuId === "") continue;
    addedLines.push({
      skuId,
      qty: qty(first(formData, `added_qty_${index}`) || "1"),
      unitPrice: first(formData, `added_price_${index}`),
      exchangeItem: false,
    });
  }

  try {
    const created = await saveNewExchange({
      originalOrderNo: first(formData, "original_order_no"),
      exchangeType: first(formData, "exchange_type"),
      paymentMode: first(formData, "payment_mode"),
      saleAmount: first(formData, "sale_amount"),
      replacementSkuId: first(formData, "replacement_sku_id"),
      replacementQty: qty(first(formData, "replacement_qty") || "1"),
      addedLines,
      notes: first(formData, "notes"),
      actorId,
      orderDate: pktToday(),
    });
    redirect(`/orders/${created.id}`);
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ExchangeError ? err.message : "The exchange order was not saved.";
    go("/orders/exchange", { error: message });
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
      exchangeType: first(formData, "exchange_type"),
      paymentMode: first(formData, "payment_mode"),
      saleAmount: first(formData, "sale_amount"),
      addedLineIds: all(formData, "added_line_id"),
      actorId,
    });
    go(`/orders/${orderId}`, { notice: "Exchange type saved." });
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ExchangeError ? err.message : "The exchange type was not saved.";
    go(`/orders/${orderId}`, { error: message });
  }
}
