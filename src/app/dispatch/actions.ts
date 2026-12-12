"use server";

import {
  bookOrdersViaApi,
  cancelApiBooking,
  generateApiLoadsheet,
  type ApiBookMode,
} from "@/lib/courier-booking";
import { withTransaction } from "@/lib/db";
import { requireActor, rethrowAuth } from "@/lib/guard";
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

function piecesOf(raw: string): number | null {
  if (!/^[1-9][0-9]?$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= 50 ? value : null;
}

function weightOf(raw: string): number | null {
  if (!/^[1-9][0-9]{0,5}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= 100_000 ? value : null;
}

function bookMode(raw: string): ApiBookMode | null {
  if (raw === "one" || raw === "each") return raw;
  return null;
}

function shortError(message: string): string {
  const clean = message.replace(/\s+/g, " ").trim();
  return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean;
}

function bookingContext() {
  return { fetch: globalThis.fetch, env: process.env };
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

export async function reviewApiBooking(formData: FormData): Promise<void> {
  await requireActor(formData, "book_dispatch");
  const orderIds = ids(formData, "order_id");
  const accountId = first(formData, "courier_account_id");
  const mode = bookMode(first(formData, "api_mode") || "one");
  const pieces = piecesOf(first(formData, "pieces") || "1");
  const weight = weightOf(first(formData, "weight_grams") || "500");
  if (orderIds.length === 0 || orderIds.some((id) => !isOrderId(id))) {
    redirectDispatch({ error: "Pick a confirmed order." }, "book");
  }
  if (!isOrderId(accountId)) {
    redirectDispatch({ error: "Pick a courier account." }, "book");
  }
  if (!mode) redirectDispatch({ error: "Pick one parcel or one CN each." }, "book");
  if (!pieces || !weight) redirectDispatch({ error: "Pieces or weight is not valid." }, "book");
  redirectDispatch(
    {
      api: "confirm",
      orders: orderIds.join(","),
      account: accountId,
      mode,
      pieces: String(pieces),
      weight: String(weight),
    },
    "api-book",
  );
}

export async function confirmApiBooking(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "book_dispatch");
  const orderIds = ids(formData, "order_id");
  const accountId = first(formData, "courier_account_id");
  const mode = bookMode(first(formData, "api_mode"));
  const pieces = piecesOf(first(formData, "pieces"));
  const weight = weightOf(first(formData, "weight_grams"));
  if (!mode || !pieces || !weight || !isOrderId(accountId) || orderIds.some((id) => !isOrderId(id))) {
    redirectDispatch({ error: "Review the booking again." }, "book");
  }
  const expectedCod: Record<string, string> = {};
  for (const orderId of orderIds) expectedCod[orderId] = first(formData, `cod_${orderId}`);
  try {
    const outcome = await withTransaction((client) =>
      bookOrdersViaApi(
        client,
        {
          orderIds,
          accountId,
          mode: mode ?? "one",
          pieces: pieces ?? 1,
          weightGrams: weight ?? 500,
          actorId: session.id,
          expectedCod,
        },
        bookingContext(),
      ),
    );
    const notice =
      outcome.booked.length > 0
        ? `Booked ${outcome.booked.map((row) => `${row.cn} for ${row.orderNos.join(", ")}`).join("; ")}. The order stays Confirmed.`
        : undefined;
    const error =
      outcome.failed.length > 0
        ? shortError(outcome.failed.map((row) => row.error).join(" "))
        : undefined;
    redirectDispatch({ notice, error }, outcome.booked.length > 0 ? "booked" : "api-book");
  } catch (err) {
    rethrowAuth(err);
    redirectDispatch({ error: "Could not book via the courier. The order was not booked." }, "api-book");
  }
}

export async function cancelApiParcel(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "book_dispatch");
  const shipmentId = first(formData, "shipment_id");
  if (!isOrderId(shipmentId)) redirectDispatch({ error: "That parcel was not found." }, "booked");
  try {
    const result = await withTransaction((client) =>
      cancelApiBooking(client, { shipmentId, actorId: session.id }, bookingContext()),
    );
    if (!result.ok) redirectDispatch({ error: shortError(result.error) }, "booked");
    redirectDispatch({ notice: "API booking cancelled. The order stays Confirmed." }, "booked");
  } catch (err) {
    rethrowAuth(err);
    redirectDispatch({ error: "Could not cancel that booking." }, "booked");
  }
}

export async function generateCourierLoadsheet(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "book_dispatch");
  const shipmentIds = ids(formData, "shipment_id");
  if (shipmentIds.length === 0 || shipmentIds.some((id) => !isOrderId(id))) {
    redirectDispatch({ error: "Pick a booked parcel." }, "booked");
  }
  try {
    const result = await withTransaction((client) =>
      generateApiLoadsheet(client, { shipmentIds, actorId: session.id }, bookingContext()),
    );
    if (!result.ok) redirectDispatch({ error: shortError(result.error) }, "booked");
    redirectDispatch(
      { notice: "Courier loadsheet saved. Hand it over to dispatch the orders." },
      "loadsheets",
    );
  } catch (err) {
    rethrowAuth(err);
    redirectDispatch({ error: "Could not generate the courier loadsheet." }, "booked");
  }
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
