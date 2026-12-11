"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { expenseError } from "@/lib/expense-format";
import { postCourierNoncodExpense } from "@/lib/expenses";
import { isOrderId } from "@/lib/order-format";
import { parseMoney } from "@/lib/import-skus";
import { settlementError } from "@/lib/settlement-format";
import { linkBankReceipt, markReceived } from "@/lib/settlements";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function go(id: string, values: Record<string, string | undefined>): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/payments/${id}${qs ? `?${qs}` : ""}`);
}

export async function markStatementReceived(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_payments");
  const id = first(formData, "settlement_id");
  if (!isOrderId(id)) redirect("/payments?error=That+statement+was+not+found.");
  try {
    await markReceived(id);
  } catch (err) {
    rethrowAuth(err);
    go(id, { error: settlementError(err) });
  }
  go(id, { notice: "Statement marked received. Matching COD orders with no amount difference are Remitted." });
}

export async function recordBankReceipt(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_payments");
  const id = first(formData, "settlement_id");
  if (!isOrderId(id)) redirect("/payments?error=That+statement+was+not+found.");
  const bankName = first(formData, "bank_name");
  const receivedDate = first(formData, "received_date");
  const amountRaw = first(formData, "amount");
  const appliedRaw = first(formData, "amount_applied") || amountRaw;
  const reference = first(formData, "bank_reference");
  const description = first(formData, "description");
  const moneyAccountId = first(formData, "money_account_id");
  if (!isOrderId(moneyAccountId)) go(id, { error: "Pick the money account this receipt arrived in." });
  if (bankName === "") go(id, { error: "Enter the bank name." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedDate)) go(id, { error: "The bank date is YYYY-MM-DD." });
  const amount = parseMoney(amountRaw);
  const applied = parseMoney(appliedRaw);
  if (!amount.ok || amount.amount === "0.00") go(id, { error: "Enter the amount that arrived." });
  if (!applied.ok || applied.amount === "0.00") go(id, { error: "Enter the amount applied to this statement." });
  try {
    await linkBankReceipt({
      settlementId: id,
      bankName,
      receivedDate,
      amount: amount.amount,
      reference,
      description,
      amountApplied: applied.amount,
      moneyAccountId,
    });
  } catch (err) {
    rethrowAuth(err);
    go(id, { error: settlementError(err) });
  }
  go(id, { notice: "Bank receipt linked. A difference of any amount stays flagged." });
}

export async function recordNoncodExpense(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_payments");
  const id = first(formData, "settlement_id");
  if (!isOrderId(id)) redirect("/payments?error=That+statement+was+not+found.");
  const amountRaw = first(formData, "amount");
  const paidFrom = first(formData, "paid_from_code").toUpperCase();
  const notes = first(formData, "notes");
  const amount = parseMoney(amountRaw);
  if (!amount.ok || amount.amount === "0.00") go(id, { error: "Enter the non-COD charge." });
  try {
    await postCourierNoncodExpense({
      settlementId: id,
      amount: amount.amount,
      paidFromCode: paidFrom,
      notes,
    });
  } catch (err) {
    rethrowAuth(err);
    go(id, { error: expenseError(err) });
  }
  go(id, { notice: "Non-COD charges saved as an expense. COD charges stay on the statement." });
}
