"use server";

import { redirect } from "next/navigation";
import { requireActor, rethrowAuth } from "@/lib/guard";
import {
  isManualOrderChannel,
  isSubmitKey,
  normalizeOrderPhone,
  orderWriteError,
  parseNonNegMoney,
  parseWholeQty,
} from "@/lib/order-desk-format";
import {
  correctManualOrder,
  createManualOrder,
  type ManualOrderDraft,
} from "@/lib/order-desk";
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

function readLines(formData: FormData, back: string): ManualOrderDraft["lines"] {
  const skuIds = formData.getAll("sku_id").map((value) => (typeof value === "string" ? value.trim() : ""));
  const qtys = formData.getAll("qty").map((value) => (typeof value === "string" ? value.trim() : ""));
  const prices = formData.getAll("unit_price").map((value) => (typeof value === "string" ? value.trim() : ""));
  const discounts = formData.getAll("line_discount").map((value) => (typeof value === "string" ? value.trim() : ""));
  const lines: ManualOrderDraft["lines"] = [];
  for (let i = 0; i < skuIds.length; i += 1) {
    const skuId = skuIds[i] ?? "";
    if (!skuId) continue;
    if (!isOrderId(skuId)) go(back, { error: "Pick a SKU from the list." });
    const qty = parseWholeQty(qtys[i] ?? "");
    const unitPrice = parseNonNegMoney(prices[i] ?? "");
    const lineDiscount = parseNonNegMoney(discounts[i] ?? "", true);
    if (qty === null) go(back, { error: "Quantity must be above zero." });
    if (unitPrice === null) go(back, { error: "Price must be zero or more." });
    if (lineDiscount === null) go(back, { error: "Line discount must be zero or more." });
    lines.push({ skuId, qty, unitPrice, lineDiscount });
  }
  if (lines.length === 0) go(back, { error: "Add at least one SKU line." });
  return lines;
}

function readDraft(formData: FormData, back: string, confirm: boolean, submitKey: string): ManualOrderDraft {
  const channel = first(formData, "channel");
  if (!isManualOrderChannel(channel)) go(back, { error: "Pick WhatsApp, Instagram, Facebook, reseller, or manual." });
  const phoneRaw = first(formData, "phone");
  const phone = normalizeOrderPhone(phoneRaw);
  if (!phone) go(back, { error: "Phone must be a Pakistani mobile, such as 03XXXXXXXXX." });
  const name = first(formData, "name");
  const city = first(formData, "city");
  const address = first(formData, "address");
  if (!name || !city || !address) go(back, { error: "Name, city, and address are required." });
  const paymentMode = first(formData, "payment_mode");
  if (paymentMode !== "cod" && paymentMode !== "bank_prepaid") go(back, { error: "Pick COD or bank prepaid." });
  const advance = parseNonNegMoney(first(formData, "advance"), true);
  const discount = parseNonNegMoney(first(formData, "discount"), true);
  if (advance === null || discount === null) go(back, { error: "Advance and discount must be zero or more." });
  return {
    channel,
    phone,
    name,
    city,
    address,
    paymentMode,
    advance,
    discount,
    notes: first(formData, "notes") || null,
    externalRef: first(formData, "external_ref") || null,
    lines: readLines(formData, back),
    confirm,
    submitKey,
  };
}

export async function saveManualOrder(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_orders");
  const back = "/orders/new";
  const submitKey = first(formData, "submit_key");
  if (!isSubmitKey(submitKey)) go(back, { error: "This form expired. Open New order again." });
  const confirm = first(formData, "save_as") === "confirmed";
  const draft = readDraft(formData, back, confirm, submitKey);
  let id = "";
  try {
    id = await createManualOrder(draft, session.id);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: orderWriteError(err) });
  }
  go(`/orders/${id}`, { notice: confirm ? "Saved and confirmed." : "Saved as Placed." });
}

export async function saveManualCorrection(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_orders");
  const id = first(formData, "order_id");
  if (!isOrderId(id)) go("/orders", { error: "That order was not found." });
  const back = `/orders/edit/${id}`;
  const draft = readDraft(formData, back, false, "correction-key");
  try {
    await correctManualOrder(id, draft, session.id);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: orderWriteError(err) });
  }
  go(`/orders/${id}`, { notice: "Manual order corrected." });
}
