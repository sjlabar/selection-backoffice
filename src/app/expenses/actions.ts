"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { expenseError, expenseMetadataSha256 } from "@/lib/expense-format";
import {
  addExpenseAttachment,
  addExpenseCategory,
  approveExpenses,
  deactivateExpenseCategory,
  deactivateRecurringTemplate,
  editExpense,
  generateRecurringDrafts,
  recordMetaDailySpend,
  renameExpenseCategory,
  restoreExpense,
  reverseExpense,
  saveExpense,
  saveRecurringTemplate,
  sendBackExpense,
  submitExpense,
  voidExpense,
} from "@/lib/expenses";
import { parseMoney } from "@/lib/import-skus";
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

function requireDate(value: string, back: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) go(back, { error: "The date is YYYY-MM-DD." });
  return value;
}

function requireAmount(value: string, back: string): string {
  const parsed = parseMoney(value);
  if (!parsed.ok || parsed.amount === "0.00") go(back, { error: "The amount has to be above zero." });
  return parsed.amount;
}

function optionalLot(value: string, back: string): string | null {
  if (value === "") return null;
  if (!isOrderId(value)) go(back, { error: "The production lot id is a number." });
  return value;
}

function expenseFields(formData: FormData, back: string) {
  const expenseDate = requireDate(first(formData, "expense_date"), back);
  const categoryCode = first(formData, "category_code").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(categoryCode)) go(back, { error: "Pick a category." });
  return {
    expenseDate,
    categoryCode,
    amount: requireAmount(first(formData, "amount"), back),
    paidFromCode: first(formData, "paid_from_code").toUpperCase(),
    paymentReference: first(formData, "payment_reference"),
    vendorName: first(formData, "vendor_name"),
    description: first(formData, "description"),
    notes: first(formData, "notes"),
    productionLotId: optionalLot(first(formData, "production_lot_id"), back),
  };
}

export async function createExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const back = "/expenses/new";
  const fields = expenseFields(formData, back);
  const submit = first(formData, "submit_now") === "1";
  let id = "";
  try {
    id = await saveExpense({ ...fields, settlementId: null, submit });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(`/expenses/${id}`, { notice: submit ? "Submitted for approval." : "Saved as a draft." });
}

export async function updateExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const id = first(formData, "expense_id");
  if (!isOrderId(id)) go("/expenses", { error: "That expense was not found." });
  const back = `/expenses/${id}`;
  const fields = expenseFields(formData, back);
  try {
    await editExpense(id, fields);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Saved. An approved expense goes back to submitted." });
}

export async function submitDraft(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const id = first(formData, "expense_id");
  const back = first(formData, "back") || "/expenses/approval";
  if (!isOrderId(id)) go(back, { error: "That expense was not found." });
  try {
    await submitExpense(id);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Submitted for approval." });
}

export async function approveSelected(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const ids = formData
    .getAll("expense_id")
    .filter((value): value is string => typeof value === "string" && isOrderId(value));
  if (ids.length === 0) go("/expenses/approval", { error: "Select at least one expense." });
  try {
    await approveExpenses(ids);
  } catch (err) {
    rethrowAuth(err);
    go("/expenses/approval", { error: expenseError(err) });
  }
  go("/expenses/approval", { notice: `Approved ${ids.length}.` });
}

export async function sendExpenseBack(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const id = first(formData, "expense_id");
  const back = first(formData, "back") || "/expenses/approval";
  if (!isOrderId(id)) go(back, { error: "That expense was not found." });
  const reason = first(formData, "reason");
  if (reason === "") go(back, { error: "A rejection reason is required." });
  try {
    await sendBackExpense(id, reason);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Sent back to draft." });
}

export async function voidSelectedExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const id = first(formData, "expense_id");
  if (!isOrderId(id)) go("/expenses", { error: "That expense was not found." });
  const back = `/expenses/${id}`;
  const reason = first(formData, "reason");
  if (reason === "") go(back, { error: "A void reason is required." });
  try {
    await voidExpense(id, reason);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Voided. The row is kept." });
}

export async function restoreSelectedExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const id = first(formData, "expense_id");
  if (!isOrderId(id)) go("/expenses", { error: "That expense was not found." });
  const back = `/expenses/${id}`;
  try {
    await restoreExpense(id);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Restored to submitted. It needs approval again." });
}

export async function reverseSelectedExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const id = first(formData, "expense_id");
  if (!isOrderId(id)) go("/expenses", { error: "That expense was not found." });
  const back = `/expenses/${id}`;
  const expenseDate = requireDate(first(formData, "expense_date"), back);
  const reason = first(formData, "reason");
  if (reason === "") go(back, { error: "A reversal reason is required." });
  let created = "";
  try {
    created = await reverseExpense(id, expenseDate, reason);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(`/expenses/${created}`, { notice: "Reversal submitted for approval. It counts as minus once approved." });
}

export async function attachReceipt(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const id = first(formData, "expense_id");
  if (!isOrderId(id)) go("/expenses", { error: "That expense was not found." });
  const back = `/expenses/${id}`;
  const fileName = first(formData, "file_name");
  const receiptRef = first(formData, "receipt_ref");
  if (fileName === "") go(back, { error: "A receipt needs a file name." });
  try {
    await addExpenseAttachment({
      expenseId: id,
      fileName,
      receiptRef,
      mimeType: first(formData, "mime_type"),
      sha256: expenseMetadataSha256(fileName, receiptRef),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(back, { notice: "Receipt metadata saved. The file itself is not stored." });
}

export async function saveMetaSpend(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const back = "/expenses/new";
  const spendDate = requireDate(first(formData, "spend_date"), back);
  const amount = requireAmount(first(formData, "amount"), back);
  let id = "";
  try {
    id = await recordMetaDailySpend({
      spendDate,
      adAccountId: first(formData, "ad_account_id"),
      amount,
      notes: first(formData, "notes"),
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go(`/expenses/${id}`, { notice: "Meta spend submitted. The SadaPay tax row follows it." });
}

export async function createRecurringTemplate(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const back = "/expenses/new";
  const name = first(formData, "name");
  if (name === "") go(back, { error: "A template needs a name." });
  const categoryCode = first(formData, "category_code").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(categoryCode)) go(back, { error: "Pick a category." });
  const startMonth = first(formData, "start_month");
  if (!/^\d{4}-\d{2}$/.test(startMonth)) go(back, { error: "The start month is YYYY-MM." });
  const amountRaw = first(formData, "amount");
  let amount: string | null = null;
  if (amountRaw !== "") amount = requireAmount(amountRaw, back);
  const dueRaw = first(formData, "due_day");
  let dueDay: number | null = null;
  if (dueRaw !== "") {
    if (!/^\d{1,2}$/.test(dueRaw)) go(back, { error: "The due day is from 1 to 28." });
    dueDay = Number(dueRaw);
  }
  try {
    await saveRecurringTemplate({
      name,
      categoryCode,
      amount,
      paidFromCode: first(formData, "paid_from_code").toUpperCase(),
      vendorName: first(formData, "vendor_name"),
      dueDay,
      startMonth: `${startMonth}-01`,
    });
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go("/expenses/new", { notice: "Template saved. Generate drafts when the month starts." });
}

export async function generateDrafts(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const back = "/expenses/new";
  const month = first(formData, "month");
  if (!/^\d{4}-\d{2}$/.test(month)) go(back, { error: "The month is YYYY-MM." });
  let count = 0;
  try {
    count = await generateRecurringDrafts(`${month}-01`);
  } catch (err) {
    rethrowAuth(err);
    go(back, { error: expenseError(err) });
  }
  go("/expenses/approval", {
    notice: count === 0 ? "No new drafts. This month is already generated." : `Created ${count} draft${count === 1 ? "" : "s"}.`,
  });
}

export async function stopTemplate(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_expenses");
  const id = first(formData, "template_id");
  if (!isOrderId(id)) go("/expenses/new", { error: "That template was not found." });
  try {
    await deactivateRecurringTemplate(id);
  } catch (err) {
    rethrowAuth(err);
    go("/expenses/new", { error: expenseError(err) });
  }
  go("/expenses/new", { notice: "Template stopped. Drafts already created stay." });
}

export async function renameCategory(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const code = first(formData, "code").toUpperCase();
  const name = first(formData, "name");
  if (!/^[A-Z][A-Z0-9_]*$/.test(code) || name === "") {
    go("/expenses/monthly", { error: "A category needs its code and a new name." });
  }
  try {
    await renameExpenseCategory(code, name);
  } catch (err) {
    rethrowAuth(err);
    go("/expenses/monthly", { error: expenseError(err) });
  }
  go("/expenses/monthly", { notice: "Category renamed. The code and the P&L group stay." });
}

export async function createCategory(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const code = first(formData, "code").toUpperCase();
  const name = first(formData, "name");
  const pnlGroup = first(formData, "pnl_group");
  if (!/^[A-Z][A-Z0-9_]*$/.test(code) || name === "" || pnlGroup === "") {
    go("/expenses/monthly", { error: "A category needs a code, a name, and a P&L group." });
  }
  try {
    await addExpenseCategory(code, name, pnlGroup);
  } catch (err) {
    rethrowAuth(err);
    go("/expenses/monthly", { error: expenseError(err) });
  }
  go("/expenses/monthly", { notice: "Category added." });
}

export async function retireCategory(formData: FormData): Promise<void> {
  await requireActor(formData, "approve");
  const code = first(formData, "code").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) go("/expenses/monthly", { error: "That category was not found." });
  try {
    await deactivateExpenseCategory(code);
  } catch (err) {
    rethrowAuth(err);
    go("/expenses/monthly", { error: expenseError(err) });
  }
  go("/expenses/monthly", { notice: "Category retired. Old expenses keep it." });
}
