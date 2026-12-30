"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { expenseError } from "@/lib/expense-format";
import { postCourierNoncodExpense } from "@/lib/expenses";
import { isOrderId } from "@/lib/order-format";
import { parseMoney } from "@/lib/import-skus";
import { settlementError } from "@/lib/settlement-format";
import { linkBankReceipt, markReceived } from "@/lib/settlements";
import { getPool } from "@/lib/db";
import {
  applyStatementPreview,
  previewStatementUpload,
  statementUploadError,
} from "@/lib/statement-upload";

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

function fieldMap(formData: FormData): Record<string, string> {
  const names = [
    "courier",
    "account",
    "statement_ref",
    "statement_date",
    "period_from",
    "period_to",
    "invoice_no",
    "courier_status",
    "net",
    "gross_cod",
    "charges",
    "taxes",
    "adjustments",
    "ibft_fee",
    "adjustment",
    "adjustment_note",
    "file_kind",
    "replace",
    "received",
    "sheet",
  ];
  const fields: Record<string, string> = {};
  for (const name of names) fields[name] = first(formData, name);
  return fields;
}

async function withPoolClient<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function previewCourierStatement(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "edit_payments");
  const file = formData.get("file");
  if (!(file instanceof File) || file.name.trim() === "") {
    redirect("/payments/upload?error=Choose+a+CSV%2C+XLSX%2C+or+Leopards+HTML+.xls+file.");
  }
  let token = "";
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const preview = await withPoolClient((client) =>
      previewStatementUpload(client, {
        actorId: actor.id,
        fileName: file.name,
        bytes,
        fields: fieldMap(formData),
      }),
    );
    token = preview.token;
  } catch (err) {
    rethrowAuth(err);
    redirect(`/payments/upload?error=${encodeURIComponent(statementUploadError(err))}`);
  }
  redirect(`/payments/upload/${token}`);
}

export async function applyCourierStatement(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "edit_payments");
  const token = first(formData, "token");
  let settlementId = "";
  try {
    const applied = await withPoolClient((client) => applyStatementPreview(client, { token, actorId: actor.id }));
    settlementId = applied.settlementId;
  } catch (err) {
    rethrowAuth(err);
    redirect(`/payments/upload/${token}?error=${encodeURIComponent(statementUploadError(err))}`);
  }
  redirect(`/payments/${settlementId}?notice=${encodeURIComponent("Statement applied from the previewed file.")}`);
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
