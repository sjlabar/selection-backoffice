"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { parseMoney } from "@/lib/import-skus";
import { isOrderId } from "@/lib/order-format";
import {
  isPartyBillType,
  parseSignedMoney,
  parseWholeQty,
  partyError,
  type PartyBillType,
} from "@/lib/party-format";
import {
  confirmDistinctBill,
  findBillIdByNo,
  saveParty,
  savePartyBill,
  setPartyOpening,
  voidPartyBill,
  type SaveBillInput,
} from "@/lib/parties";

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

function partyFields(formData: FormData, back: string) {
  const partyCode = first(formData, "party_code");
  const name = first(formData, "name");
  if (!partyCode || !name) go(back, { error: "A party needs a code and a name." });
  const creditRaw = first(formData, "credit_limit");
  let creditLimit: string | null = null;
  if (creditRaw) {
    const parsed = parseMoney(creditRaw);
    if (!parsed.ok) go(back, { error: "The credit limit is not a number." });
    creditLimit = parsed.amount;
  }
  const termsRaw = first(formData, "terms_days");
  let paymentTermsDays: number | null = null;
  if (termsRaw) {
    if (!/^\d{1,3}$/.test(termsRaw)) go(back, { error: "Payment terms are a number of days." });
    paymentTermsDays = Number(termsRaw);
  }
  const opening = parseSignedMoney(first(formData, "opening_balance") || "0");
  if (!opening.ok) go(back, { error: "The opening balance is not a number." });
  const openingDate = first(formData, "opening_date");
  if (openingDate && !/^\d{4}-\d{2}-\d{2}$/.test(openingDate)) go(back, { error: "The opening date is YYYY-MM-DD." });
  return {
    partyCode,
    name,
    contactName: first(formData, "contact_name"),
    phone: first(formData, "phone"),
    city: first(formData, "city"),
    address: first(formData, "address"),
    isBuyer: first(formData, "is_buyer") === "1",
    isSupplier: first(formData, "is_supplier") === "1",
    creditLimit,
    paymentTermsDays,
    openingBalance: opening.amount,
    openingDate: openingDate || null,
    notes: first(formData, "notes"),
    isActive: first(formData, "is_active") !== "0",
  };
}

export async function createParty(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_parties");
  const back = "/parties/new";
  const fields = partyFields(formData, back);
  let id = "";
  try {
    id = await saveParty({ ...fields, partyId: null });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: partyError(err) });
  }
  go(`/parties/${id}`, { notice: "Party saved." });
}

export async function updateOpening(formData: FormData): Promise<void> {
  await requireActor(formData, "set_party_opening");
  const partyId = first(formData, "party_id");
  const back = isOrderId(partyId) ? `/parties/${partyId}` : "/parties";
  if (!isOrderId(partyId)) go("/parties", { error: "That party was not found." });
  const opening = parseSignedMoney(first(formData, "opening_balance") || "0");
  if (!opening.ok) go(back, { error: "The opening balance is not a number." });
  const openingDate = first(formData, "opening_date");
  if (opening.amount !== "0.00" && !/^\d{4}-\d{2}-\d{2}$/.test(openingDate)) {
    go(back, { error: "An opening balance needs a date." });
  }
  const reason = first(formData, "reason");
  if (!reason) go(back, { error: "Changing an opening balance needs a reason." });
  try {
    await setPartyOpening(partyId, opening.amount, openingDate || null, reason);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: partyError(err) });
  }
  go(back, { notice: "Opening balance updated." });
}

function billLines(formData: FormData, back: string): SaveBillInput["lines"] {
  const lines: SaveBillInput["lines"] = [];
  for (let i = 0; i < 12; i += 1) {
    const skuCode = first(formData, `line_sku_${i}`);
    const qtyRaw = first(formData, `line_qty_${i}`);
    const rateRaw = first(formData, `line_rate_${i}`);
    if (!skuCode && !qtyRaw && !rateRaw) continue;
    const qty = parseWholeQty(qtyRaw);
    const rate = parseMoney(rateRaw);
    if (!skuCode || qty === null || !rate.ok) go(back, { error: "Each line needs a SKU, a whole qty, and a rate." });
    const location = first(formData, `line_location_${i}`).toUpperCase();
    lines.push({
      id: first(formData, `line_id_${i}`) || null,
      skuCode,
      qty,
      rate: rate.amount,
      belowCostConfirmed: first(formData, `line_below_${i}`) === "1",
      rateConfirmed: first(formData, `line_rate_ok_${i}`) === "1",
      toLocationCode: location === "DMG" || location === "WH" ? location : null,
    });
  }
  return lines;
}

function billPayments(formData: FormData, back: string): SaveBillInput["payments"] {
  const payments: SaveBillInput["payments"] = [];
  for (let i = 0; i < 4; i += 1) {
    const amountRaw = first(formData, `pay_amount_${i}`);
    const account = first(formData, `pay_account_${i}`).toUpperCase();
    const offset = first(formData, `pay_offset_${i}`) === "1";
    const note = first(formData, `pay_note_${i}`);
    if (!amountRaw && !account && !note) continue;
    const amount = parseMoney(amountRaw);
    if (!amount.ok) go(back, { error: "A payment amount has to be above zero." });
    if (!offset && !account) go(back, { error: "Pick an account or mark the row as an offset." });
    if (offset && !note) go(back, { error: "An offset payment needs a note." });
    payments.push({
      accountCode: offset ? null : account,
      amount: amount.amount,
      isOffset: offset,
      offsetNote: note,
      reference: first(formData, `pay_ref_${i}`),
    });
  }
  return payments;
}

async function billInput(formData: FormData, back: string, billId: string | null): Promise<SaveBillInput> {
  const billTypeRaw = first(formData, "bill_type");
  if (!isPartyBillType(billTypeRaw)) go(back, { error: "Pick a bill type." });
  const billType: PartyBillType = billTypeRaw;
  const billDate = requireDate(first(formData, "bill_date"), back);
  const partyId = first(formData, "party_id");
  const discountRaw = first(formData, "discount") || "0";
  const discount = parseMoney(discountRaw);
  if (!discount.ok) go(back, { error: "The discount is not a number." });
  const originalNo = first(formData, "original_bill_no");
  let originalBillId: string | null = null;
  if (originalNo) {
    originalBillId = await findBillIdByNo(originalNo);
    if (!originalBillId) go(back, { error: "The original bill number was not found." });
  }
  const lines = billLines(formData, back);
  const payments = billPayments(formData, back);
  const paid = payments.reduce((sum, row) => sum + Number(row.amount), 0);
  const amount = billType === "payment" || billType === "adjustment" ? paid.toFixed(2) : null;
  return {
    billId,
    billType,
    billDate,
    partyId: partyId || null,
    walkInName: first(formData, "walk_in_name"),
    originalBillId,
    discount: discount.amount,
    amount,
    notes: first(formData, "notes"),
    lines,
    payments,
    negativeOverride: first(formData, "negative_override") === "1",
    overrideReason: first(formData, "override_reason"),
  };
}

export async function createBill(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_parties");
  const back = "/parties/bills/new";
  const input = await billInput(formData, back, null);
  let id = "";
  try {
    id = await savePartyBill(input);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: partyError(err) });
  }
  go(`/parties/bills/${id}`, { notice: "Bill saved." });
}

export async function updateBill(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_parties");
  const billId = first(formData, "bill_id");
  if (!isOrderId(billId)) go("/parties", { error: "That bill was not found." });
  const back = `/parties/bills/${billId}/edit`;
  const input = await billInput(formData, back, billId);
  try {
    await savePartyBill(input);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: partyError(err) });
  }
  go(`/parties/bills/${billId}`, { notice: "Bill updated. Stock moved only by the difference." });
}

export async function voidBill(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_parties");
  const billId = first(formData, "bill_id");
  const back = isOrderId(billId) ? `/parties/bills/${billId}` : "/parties";
  if (!isOrderId(billId)) go("/parties", { error: "That bill was not found." });
  const reason = first(formData, "void_reason");
  if (!reason) go(back, { error: "Voiding a bill needs a reason." });
  try {
    await voidPartyBill(billId, reason, first(formData, "negative_override") === "1", first(formData, "override_reason"));
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: partyError(err) });
  }
  go(back, { notice: "Bill voided. The row is kept." });
}

export async function confirmDistinct(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_parties");
  const billId = first(formData, "bill_id");
  if (!isOrderId(billId)) go("/parties/review", { error: "That bill was not found." });
  try {
    await confirmDistinctBill(billId, first(formData, "review_note"));
  } catch (err) {
    rethrowAuth(err);
    go("/parties/review", { error: partyError(err) });
  }
  go("/parties/review", { notice: "Marked as a separate sale. It now counts. History stock stays unposted." });
}

export async function voidDuplicate(formData: FormData): Promise<void> {
  await requireActor(formData, "manage_parties");
  const billId = first(formData, "bill_id");
  if (!isOrderId(billId)) go("/parties/review", { error: "That bill was not found." });
  const reason = first(formData, "void_reason") || "Duplicate of another bill";
  try {
    await voidPartyBill(billId, reason, false, "");
  } catch (err) {
    rethrowAuth(err);
    go("/parties/review", { error: partyError(err) });
  }
  go("/parties/review", { notice: "Voided as a duplicate. It does not count." });
}
