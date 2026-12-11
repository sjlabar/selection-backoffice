"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { hasPermission } from "@/lib/permissions";
import { forbidden, redirect } from "next/navigation";
import { parseMoney } from "@/lib/import-skus";
import { isOrderId } from "@/lib/order-format";
import { parseWholeQty } from "@/lib/party-format";
import {
  addPackingLine,
  approvePackingCost,
  completePacking,
  decideDocument,
  issueFabric,
  removePackingLine,
  saveCharge,
  saveFabricPurchase,
  saveLot,
  savePackingBatch,
  saveStage,
  saveSupplierPayment,
  setLotStatus,
  setPackingCost,
  stockPacking,
  voidPacking,
} from "@/lib/production";
import {
  isLotCostType,
  isLotStage,
  isLotUnit,
  isProductionAction,
  isProductionDocKind,
  productionError,
  productionPath,
} from "@/lib/production-format";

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

function requireDate(value: string, back: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) go(back, { error: "The date is YYYY-MM-DD." });
  return value;
}

function requireAmount(value: string, back: string): string {
  const parsed = parseMoney(value);
  if (!parsed.ok || parsed.amount === "0.00") go(back, { error: "The amount has to be above zero." });
  return parsed.amount;
}

function optionalAmount(value: string, back: string): string | null {
  if (value === "") return null;
  const parsed = parseMoney(value);
  if (!parsed.ok) go(back, { error: "The quantity is a number." });
  return parsed.amount;
}

function requireId(value: string, back: string, label: string): string {
  if (!isOrderId(value)) go(back, { error: `${label} was not found.` });
  return value;
}

export async function createLot(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_production");
  const back = "/production";
  const designName = first(formData, "design_name");
  if (designName === "") go(back, { error: "A lot needs a design name." });
  const expectedRaw = first(formData, "expected_pcs");
  const expectedPcs = expectedRaw === "" ? null : parseWholeQty(expectedRaw);
  if (expectedRaw !== "" && expectedPcs === null) go(back, { error: "Expected pieces have to be above zero." });
  let id = "";
  try {
    id = await saveLot({
      id: null,
      designName,
      fabricType: first(formData, "fabric_type"),
      expectedPcs,
      notes: first(formData, "notes"),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(`/production/${id}`, { notice: "Lot saved." });
}

export async function updateLot(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_production");
  const id = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${id}`;
  const designName = first(formData, "design_name");
  if (designName === "") go(back, { error: "A lot needs a design name." });
  const expectedRaw = first(formData, "expected_pcs");
  const expectedPcs = expectedRaw === "" ? null : parseWholeQty(expectedRaw);
  if (expectedRaw !== "" && expectedPcs === null) go(back, { error: "Expected pieces have to be above zero." });
  try {
    await saveLot({
      id,
      designName,
      fabricType: first(formData, "fabric_type"),
      expectedPcs,
      notes: first(formData, "notes"),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Lot saved." });
}

export async function closeOrCancelLot(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_production");
  const id = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${id}`;
  const status = first(formData, "status");
  if (status !== "closed" && status !== "cancelled") go(back, { error: "Choose close or cancel." });
  try {
    await setLotStatus(id, status, first(formData, "reason"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: status === "closed" ? "Lot closed." : "Lot cancelled." });
}

export async function createFabricPurchase(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_production");
  const back = "/production/fabric";
  const supplierId = requireId(first(formData, "supplier_id"), back, "The supplier");
  const fabricType = first(formData, "fabric_type");
  if (fabricType === "") go(back, { error: "Fabric needs a type." });
  try {
    await saveFabricPurchase({
      purchaseDate: requireDate(first(formData, "purchase_date"), back),
      supplierId,
      fabricType,
      designColour: first(formData, "design_colour"),
      qtyMeters: requireAmount(first(formData, "qty_meters"), back),
      ratePerMeter: requireAmount(first(formData, "rate_per_meter"), back),
      invoiceRef: first(formData, "invoice_ref"),
      notes: first(formData, "notes"),
      submit: first(formData, "submit_now") === "1",
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Purchase saved." });
}

export async function issueLotFabric(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}`;
  try {
    await issueFabric({
      lotId,
      purchaseId: requireId(first(formData, "fabric_purchase_id"), back, "The purchase"),
      meters: requireAmount(first(formData, "meters"), back),
      issuedDate: requireDate(first(formData, "issued_date"), back),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Fabric issued to the lot." });
}

export async function saveLotStage(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}`;
  const stage = first(formData, "stage");
  if (!isLotStage(stage)) go(back, { error: "Pick a stage." });
  const unitIn = first(formData, "unit_in");
  const unitOut = first(formData, "unit_out");
  if (!isLotUnit(unitIn) || !isLotUnit(unitOut)) go(back, { error: "Pick meters or pieces." });
  const batchNo = parseWholeQty(first(formData, "batch_no") || "1");
  if (batchNo === null || batchNo > 32767) go(back, { error: "The batch number has to be at least 1." });
  const vendor = first(formData, "vendor_id");
  const location = first(formData, "location_id");
  const sentDate = first(formData, "sent_date");
  const receivedDate = first(formData, "received_date");
  try {
    await saveStage({
      lotId,
      stage,
      batchNo,
      vendorId: vendor === "" ? null : requireId(vendor, back, "The vendor"),
      locationId: location === "" ? null : requireId(location, back, "The location"),
      unitIn,
      qtySent: optionalAmount(first(formData, "qty_sent"), back),
      sentDate: sentDate === "" ? null : requireDate(sentDate, back),
      unitOut,
      qtyReceived: optionalAmount(first(formData, "qty_received"), back),
      receivedDate: receivedDate === "" ? null : requireDate(receivedDate, back),
      markDone: first(formData, "mark_done") === "1",
      notes: first(formData, "notes"),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Stage saved. Stock is not posted here." });
}

export async function createLotCharge(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}`;
  const costType = first(formData, "cost_type");
  if (!isLotCostType(costType)) go(back, { error: "Pick a charge type. Fabric stays on the purchase." });
  const stage = first(formData, "lot_stage_id");
  try {
    await saveCharge({
      lotId,
      stageId: stage === "" ? null : requireId(stage, back, "That stage"),
      costType,
      vendorId: requireId(first(formData, "vendor_id"), back, "The vendor"),
      chargeDate: requireDate(first(formData, "charge_date"), back),
      amount: requireAmount(first(formData, "amount"), back),
      invoiceRef: first(formData, "invoice_ref"),
      description: first(formData, "description"),
      submit: first(formData, "submit_now") === "1",
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Charge saved." });
}

export async function createSupplierPayment(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_production");
  const back = productionPath(first(formData, "back"), "/production/payables");
  const lot = first(formData, "lot_id");
  try {
    await saveSupplierPayment({
      partyId: requireId(first(formData, "party_id"), back, "The supplier"),
      paymentDate: requireDate(first(formData, "payment_date"), back),
      amount: requireAmount(first(formData, "amount"), back),
      accountId: requireId(first(formData, "account_id"), back, "The account"),
      reference: first(formData, "payment_reference"),
      lotId: lot === "" ? null : requireId(lot, back, "That lot"),
      notes: first(formData, "notes"),
      submit: first(formData, "submit_now") === "1",
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Supplier payment saved." });
}

export async function decideProductionDoc(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "edit_production");
  const back = productionPath(first(formData, "back"), "/production");
  const kind = first(formData, "kind");
  const action = first(formData, "action");
  if (!isProductionDocKind(kind) || !isProductionAction(action)) go(back, { error: "That action is not available." });
  if (action !== "submit" && !hasPermission(actor.roles, "approve")) forbidden();
  try {
    await decideDocument(kind, requireId(first(formData, "doc_id"), back, "That document"), action, first(formData, "reason"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  const notice =
    action === "approve" ? "Approved." : action === "void" ? "Voided." : action === "submit" ? "Submitted." : "Sent back.";
  go(back, { notice });
}

export async function createPackingBatch(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  const batchNo = parseWholeQty(first(formData, "batch_no") || "1");
  if (batchNo === null || batchNo > 32767) go(back, { error: "The batch number has to be at least 1." });
  try {
    await savePackingBatch({
      lotId,
      batchNo,
      packedDate: requireDate(first(formData, "packed_date"), back),
      history: first(formData, "is_history_import") === "1",
      notes: first(formData, "notes"),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Batch saved. Stock is not in yet." });
}

export async function addPackedLine(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  const qty = parseWholeQty(first(formData, "qty_packed"));
  if (qty === null) go(back, { error: "Packed pieces have to be above zero." });
  try {
    await addPackingLine(requireId(first(formData, "batch_id"), back, "That batch"), requireId(first(formData, "sku_id"), back, "That SKU"), qty);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Line saved." });
}

export async function deletePackedLine(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await removePackingLine(requireId(first(formData, "line_id"), back, "That line"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Line removed." });
}

export async function markPackingDone(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await completePacking(requireId(first(formData, "batch_id"), back, "That batch"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Packing stage is done. Stock is still not in." });
}

export async function markBatchStocked(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await stockPacking(requireId(first(formData, "batch_id"), back, "That batch"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Batch stocked at the warehouse." });
}

export async function voidPackedBatch(formData: FormData): Promise<void> {
  await requireActor(formData, "pack_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await voidPacking(
      requireId(first(formData, "batch_id"), back, "That batch"),
      first(formData, "reason"),
      first(formData, "negative_override") === "1",
      first(formData, "override_reason"),
    );
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Batch voided." });
}

export async function saveTypedCost(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_production");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await setPackingCost(
      requireId(first(formData, "line_id"), back, "That line"),
      requireAmount(first(formData, "unit_cost"), back),
      first(formData, "submit_now") === "1",
    );
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Typed cost saved. Only the Owner sees the amount on this screen." });
}

export async function approveTypedCost(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const lotId = requireId(first(formData, "lot_id"), "/production", "That lot");
  const back = `/production/${lotId}/packing`;
  try {
    await approvePackingCost(requireId(first(formData, "line_id"), back, "That line"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: productionError(err) });
  }
  go(back, { notice: "Typed cost approved." });
}
