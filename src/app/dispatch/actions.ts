"use server";

import { requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { isOrderId } from "@/lib/order-format";
import {
  addParcelsToLoadsheet,
  addPendingCn,
  bookParcel,
  cnPatternMismatch,
  courierHasAccounts,
  createLoadsheetWithParcels,
  handOverByHand,
  handOverSheet,
} from "@/lib/dispatch";
import { parsePickupTime } from "@/lib/dispatch-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function ids(formData: FormData, name: string): string[] {
  return formData
    .getAll(name)
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function bookRestore(formData: FormData): Record<string, string> {
  const pending = formData.get("cn_pending") === "1";
  return {
    orders: ids(formData, "order_id").join(","),
    delivery_method: first(formData, "delivery_method"),
    courier_id: first(formData, "courier_id"),
    courier_account_id: first(formData, "courier_account_id"),
    cn: first(formData, "cn"),
    ...(pending ? { cn_pending: "1" } : {}),
    hand_note: first(formData, "hand_note"),
  };
}

function redirectDispatch(values: Record<string, string | undefined>, hash?: string): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/dispatch${qs ? `?${qs}` : ""}${hash ? `#${hash}` : ""}`);
}

function blankToNull(value: string): string | null {
  return value.length > 0 ? value : null;
}

export async function bookShipment(formData: FormData): Promise<void> {
  await requireActor(formData, "book_dispatch");
  const orderIds = ids(formData, "order_id");
  const deliveryMethod = first(formData, "delivery_method");
  const courierId = first(formData, "courier_id");
  const accountId = first(formData, "courier_account_id");
  const cn = first(formData, "cn");
  const cnPending = formData.get("cn_pending") === "1";
  const handNote = first(formData, "hand_note");
  const cnOverride = formData.get("cn_override") === "1";

  if (orderIds.length === 0 || orderIds.some((id) => !isOrderId(id))) {
    redirectDispatch({ error: "Pick a confirmed order.", ...bookRestore(formData) }, "book");
  }
  if (deliveryMethod !== "courier" && deliveryMethod !== "hand_delivered") {
    redirectDispatch({ error: "Pick a delivery method.", ...bookRestore(formData) }, "book");
  }
  if (deliveryMethod === "courier" && !isOrderId(courierId)) {
    redirectDispatch({ error: "Pick a courier.", ...bookRestore(formData) }, "book");
  }
  if (accountId && !isOrderId(accountId)) {
    redirectDispatch({ error: "Pick a courier account from the list.", ...bookRestore(formData) }, "book");
  }
  if (deliveryMethod === "courier" && cnPending && cn.length > 0) {
    redirectDispatch({ error: "Clear the CN, or untick CN baad mein.", ...bookRestore(formData) }, "book");
  }
  if (
    deliveryMethod === "courier" &&
    !cnPending &&
    cn.length > 0 &&
    !cnOverride &&
    (await cnPatternMismatch(courierId, cn))
  ) {
    redirectDispatch(
      {
        warn: "cn_pattern",
        orders: orderIds.join(","),
        delivery_method: deliveryMethod,
        courier_id: courierId,
        courier_account_id: accountId,
        cn,
        hand_note: handNote,
      },
      "book",
    );
  }

  const result = await bookParcel({
    orderIds,
    deliveryMethod,
    courierId: deliveryMethod === "courier" ? courierId : null,
    accountId: deliveryMethod === "courier" ? blankToNull(accountId) : null,
    cnRaw: deliveryMethod === "courier" && !cnPending ? blankToNull(cn) : null,
    cnPending: deliveryMethod === "courier" && cnPending,
    handNote: deliveryMethod === "hand_delivered" ? blankToNull(handNote) : null,
  });
  if (!result.ok) redirectDispatch({ error: result.error, ...bookRestore(formData) }, "book");
  redirectDispatch({ notice: "Parcel booked. The order stays Confirmed until handover." }, "booked");
}

export async function buildLoadsheet(formData: FormData): Promise<void> {
  await requireActor(formData, "book_dispatch");
  const shipmentIds = ids(formData, "shipment_id");
  const target = first(formData, "target");
  const accountId = first(formData, "courier_account_id");
  const challan = first(formData, "challan");
  const courierId = first(formData, "courier_id");

  if (shipmentIds.length === 0 || shipmentIds.some((id) => !isOrderId(id))) {
    redirectDispatch({ error: "Pick a booked parcel." }, "booked");
  }

  if (target === "new") {
    if (!isOrderId(courierId)) {
      redirectDispatch({ error: "Pick the courier for the new loadsheet." }, "booked");
    }
    if (accountId && !isOrderId(accountId)) {
      redirectDispatch({ error: "Pick a courier account from the list." }, "booked");
    }
    if (!accountId && (await courierHasAccounts(courierId))) {
      redirectDispatch({ error: "Pick the courier account for this loadsheet." }, "booked");
    }
    const result = await createLoadsheetWithParcels({
      courierId,
      accountId: blankToNull(accountId),
      challan: blankToNull(challan),
      shipmentIds,
    });
    if (!result.ok) redirectDispatch({ error: result.error }, "booked");
    redirectDispatch({ notice: "Loadsheet opened. Hand it over to dispatch the orders." }, "loadsheets");
  }

  if (!isOrderId(target)) {
    redirectDispatch({ error: "Pick a loadsheet." }, "booked");
  }
  const result = await addParcelsToLoadsheet(target, shipmentIds);
  if (!result.ok) redirectDispatch({ error: result.error }, "booked");
  redirectDispatch({ notice: "Parcels added to the open loadsheet." }, "loadsheets");
}

export async function confirmHandover(formData: FormData): Promise<void> {
  await requireActor(formData, "hand_over_dispatch");
  const loadsheetId = first(formData, "loadsheet_id");
  const handedTo = first(formData, "handed_over_to");
  const pickupRaw = first(formData, "pickup_at");
  if (!isOrderId(loadsheetId)) {
    redirectDispatch({ error: "That loadsheet was not found." }, "loadsheets");
  }
  if (handedTo.length === 0) {
    redirectDispatch({ error: "Handed over to is required." }, "loadsheets");
  }
  const pickupAt = parsePickupTime(pickupRaw);
  if (pickupRaw.length > 0 && pickupAt === null) {
    redirectDispatch({ error: "Pickup time is not a real date." }, "loadsheets");
  }
  const negativeOverride = formData.get("negative_override") === "1";
  const overrideReason = first(formData, "override_reason");
  if (negativeOverride && overrideReason.length === 0) {
    redirectDispatch({ error: "A negative-stock override needs a reason." }, "loadsheets");
  }
  const result = await handOverSheet({
    loadsheetId,
    handedTo,
    pickupAt,
    negativeOverride,
    overrideReason: negativeOverride ? overrideReason : null,
  });
  if (!result.ok) redirectDispatch({ error: result.error }, "loadsheets");
  redirectDispatch(
    { notice: "Loadsheet handed over. The orders are Dispatched." },
    "loadsheets",
  );
}

export async function confirmHandDelivery(formData: FormData): Promise<void> {
  await requireActor(formData, "hand_over_dispatch");
  const shipmentId = first(formData, "shipment_id");
  if (!isOrderId(shipmentId)) {
    redirectDispatch({ error: "That parcel was not found." }, "hand");
  }
  const negativeOverride = formData.get("negative_override") === "1";
  const overrideReason = first(formData, "override_reason");
  if (negativeOverride && overrideReason.length === 0) {
    redirectDispatch({ error: "A negative-stock override needs a reason." }, "hand");
  }
  const result = await handOverByHand({
    shipmentId,
    negativeOverride,
    overrideReason: negativeOverride ? overrideReason : null,
  });
  if (!result.ok) redirectDispatch({ error: result.error }, "hand");
  redirectDispatch({ notice: "Hand delivery handed over. The order is Dispatched." }, "hand");
}

export async function savePendingCn(formData: FormData): Promise<void> {
  await requireActor(formData, "book_dispatch");
  const shipmentId = first(formData, "shipment_id");
  const cn = first(formData, "cn");
  const cnOverride = formData.get("cn_override") === "1";
  if (!isOrderId(shipmentId)) {
    redirectDispatch({ error: "That parcel was not found." }, "cn-pending");
  }
  if (cn.length === 0) {
    redirectDispatch({ error: "A CN is required." }, "cn-pending");
  }
  const courierId = first(formData, "courier_id");
  if (
    !cnOverride &&
    isOrderId(courierId) &&
    (await cnPatternMismatch(courierId, cn))
  ) {
    redirectDispatch(
      {
        warn: "cn_pending_pattern",
        shipment_id: shipmentId,
        courier_id: courierId,
        cn,
      },
      "cn-pending",
    );
  }
  const result = await addPendingCn(shipmentId, cn);
  if (!result.ok) redirectDispatch({ error: result.error }, "cn-pending");
  redirectDispatch({ notice: "CN saved. The order status is unchanged." }, "cn-pending");
}
