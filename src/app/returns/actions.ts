"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { isOrderId } from "@/lib/order-format";
import {
  closeNotFoundScan,
  findOrderIdByNo,
  getReturnDraft,
  lookupReturnOrder,
  openNewReturnBatch,
  returnError,
  saveReturnReceipt,
  scanReturnCn,
} from "@/lib/returns";
import {
  isReturnKind,
  isReturnReason,
  parsePieceQty,
  type ReturnKind,
  type ReturnReason,
} from "@/lib/returns-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function redirectReturns(values: Record<string, string | undefined>, hash?: string): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/returns${qs ? `?${qs}` : ""}${hash ? `#${hash}` : ""}`);
}

export async function startBatch(formData: FormData): Promise<void> {
  await requireActor(formData, "scan_returns");
  let batchNo: string;
  try {
    batchNo = await openNewReturnBatch();
  } catch (err) {
    rethrowAuth(err);
    redirectReturns({ error: returnError(err) }, "scan");
  }
  redirectReturns({ notice: `Batch ${batchNo} is open.` }, "scan");
}

export async function scanCn(formData: FormData): Promise<void> {
  await requireActor(formData, "scan_returns");
  const cn = first(formData, "cn");
  const courierId = first(formData, "courier_id");
  if (cn.length === 0) {
    redirectReturns({ error: "Scan a CN." }, "scan");
  }
  if (courierId && !isOrderId(courierId)) {
    redirectReturns({ error: "Pick a courier.", cn }, "scan");
  }
  let outcome: Awaited<ReturnType<typeof scanReturnCn>>;
  try {
    outcome = await scanReturnCn(cn, courierId || null);
  } catch (err) {
    rethrowAuth(err);
    redirectReturns({ error: returnError(err), cn }, "scan");
  }
  if (outcome.kind === "choose") {
    redirectReturns({ result: "choose", cn }, "scan");
  }
  if (outcome.kind === "invalid") {
    redirectReturns({ result: "invalid", cn }, "scan");
  }
  if (outcome.kind === "not_found") {
    redirectReturns({ result: "not_found", cn }, "scan");
  }
  if (outcome.kind === "duplicate") {
    redirectReturns({ result: "duplicate", shipment: outcome.shipmentId, cn }, "scan");
  }
  redirectReturns({ result: "matched", shipment: outcome.shipmentId, scan: outcome.scanId, cn }, "scan");
}

export async function findOrder(formData: FormData): Promise<void> {
  await requireActor(formData, "scan_returns");
  const orderNo = first(formData, "order_no");
  const linkId = first(formData, "link_id");
  if (orderNo.length === 0) {
    redirectReturns({ error: "Enter an order number." }, linkId ? "not-found" : "scan");
  }
  if (linkId && !isOrderId(linkId)) {
    redirectReturns({ error: "That not-found row is not valid." }, "not-found");
  }
  const found = await lookupReturnOrder(orderNo);
  if (!found.ok) {
    redirectReturns({ error: found.error, ...(linkId ? { link: linkId } : {}) }, linkId ? "not-found" : "scan");
  }
  if (linkId && !found.shipmentId) {
    redirectReturns({ error: "That order has no parcel to receive.", link: linkId }, "not-found");
  }
  redirectReturns(
    {
      result: "matched",
      ...(found.shipmentId ? { shipment: found.shipmentId } : { order: found.orderId }),
      ...(linkId ? { link: linkId } : {}),
      cn: orderNo,
    },
    "scan",
  );
}

export async function saveReceipt(formData: FormData): Promise<void> {
  await requireActor(formData, "scan_returns");
  const shipmentId = first(formData, "shipment_id");
  const orderId = first(formData, "order_id");
  const scanId = first(formData, "scan_id");
  const linkId = first(formData, "link_id");
  const rawScan = first(formData, "raw_scan");
  const kind = first(formData, "return_kind");
  const reason = first(formData, "return_reason");
  const reasonNote = first(formData, "reason_note");
  const replacementNo = first(formData, "replacement_order_no");
  const back = {
    result: "matched",
    ...(shipmentId ? { shipment: shipmentId } : {}),
    ...(orderId ? { order: orderId } : {}),
    ...(scanId ? { scan: scanId } : {}),
    ...(linkId ? { link: linkId } : {}),
    ...(rawScan ? { cn: rawScan } : {}),
  };

  if (shipmentId && !isOrderId(shipmentId)) {
    redirectReturns({ error: "That parcel is not valid.", ...back }, "scan");
  }
  if (orderId && !isOrderId(orderId)) {
    redirectReturns({ error: "That order is not valid.", ...back }, "scan");
  }
  if (!shipmentId && !orderId) {
    redirectReturns({ error: "Scan a CN or find an order.", ...back }, "scan");
  }
  if (linkId && !isOrderId(linkId)) {
    redirectReturns({ error: "That not-found row is not valid.", ...back }, "scan");
  }
  if (linkId && !shipmentId) {
    redirectReturns({ error: "Link a not-found CN to a parcel.", ...back }, "scan");
  }
  if (!isReturnKind(kind) || !isReturnReason(reason)) {
    redirectReturns({ error: "Pick a return kind and a reason.", ...back }, "scan");
  }
  if (scanId && !isOrderId(scanId)) {
    redirectReturns({ error: "Scan the CN again.", ...back }, "scan");
  }

  const draft = await getReturnDraft({
    shipmentId: shipmentId || null,
    orderId: shipmentId ? null : orderId || null,
  });
  if (!draft) {
    redirectReturns({ error: "That parcel was not found.", ...back }, "scan");
  }
  if (draft.existing_receipt_no) {
    redirectReturns(
      { error: `Already received in ${draft.existing_receipt_no}.`, ...back },
      "scan",
    );
  }
  if (draft.blocked_reason) {
    redirectReturns({ error: draft.blocked_reason, ...back }, "scan");
  }

  let replacementOrderId: string | null = null;
  if (kind === "exchange") {
    if (replacementNo.length === 0) {
      redirectReturns({ error: "An exchange needs the replacement order.", ...back }, "scan");
    }
    replacementOrderId = await findOrderIdByNo(replacementNo);
    if (!replacementOrderId) {
      redirectReturns({ error: "Replacement order was not found.", ...back }, "scan");
    }
  }

  const lines = [];
  for (const line of draft.lines) {
    const sellable = parsePieceQty(first(formData, `sellable_${line.order_line_id}`));
    const damaged = parsePieceQty(first(formData, `damaged_${line.order_line_id}`));
    const missing = parsePieceQty(first(formData, `missing_${line.order_line_id}`));
    if (sellable === null || damaged === null || missing === null) {
      redirectReturns(
        { error: "Enter sellable, damaged, and missing as whole pieces.", ...back },
        "scan",
      );
    }
    lines.push({
      order_line_id: line.order_line_id,
      qty_sellable: sellable,
      qty_damaged: damaged,
      qty_missing: missing,
    });
  }

  const saved = await saveReturnReceipt({
    shipmentId: shipmentId || null,
    orderId: shipmentId ? null : orderId || null,
    scanId: scanId || null,
    linkId: linkId || null,
    rawScan,
    kind: kind as ReturnKind,
    reason: reason as ReturnReason,
    reasonNote,
    replacementOrderId,
    lines,
  });
  if (!saved.ok) redirectReturns({ error: saved.error, ...back }, "scan");
  const orders = saved.orderNos ? ` ${saved.orderNos} is Returned.` : "";
  redirectReturns({ notice: `Received ${saved.receiptNo}.${orders}` }, "scan");
}

export async function closeNotFound(formData: FormData): Promise<void> {
  await requireActor(formData, "scan_returns");
  const queueId = first(formData, "queue_id");
  const status = first(formData, "status");
  const note = first(formData, "note");
  if (!isOrderId(queueId)) {
    redirectReturns({ error: "That not-found row is not valid." }, "not-found");
  }
  if (status !== "scan_error" && status !== "ignored") {
    redirectReturns({ error: "Close it as a scan error or ignored." }, "not-found");
  }
  if (note.length === 0) {
    redirectReturns({ error: "A note is required to close a not-found scan." }, "not-found");
  }
  const closed = await closeNotFoundScan(queueId, status, note);
  if (!closed.ok) redirectReturns({ error: closed.error }, "not-found");
  redirectReturns({ notice: "Not-found scan closed." }, "not-found");
}
