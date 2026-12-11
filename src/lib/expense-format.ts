import { createHash } from "node:crypto";

export const EXPENSE_STATUSES = ["draft", "submitted", "approved", "voided"] as const;

export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

export const PNL_GROUPS = [
  ["advertising", "Advertising"],
  ["ads_tax_charges", "Ads tax and charges"],
  ["courier_non_cod", "Courier (non-COD)"],
  ["staff", "Staff"],
  ["premises_utilities", "Premises and utilities"],
  ["packing_material", "Packing material"],
  ["transport", "Transport"],
  ["office_misc", "Office and misc"],
  ["software_subscriptions", "Software"],
  ["production_extra", "Production extra"],
  ["production_lot_cost", "Production lot cost"],
] as const;

const PNL_LABEL = new Map<string, string>(PNL_GROUPS);

export function pnlGroupLabel(group: string): string {
  return PNL_LABEL.get(group) ?? group;
}

export function expenseStatusLabel(status: string): string {
  if (status === "draft") return "Draft";
  if (status === "submitted") return "Submitted";
  if (status === "approved") return "Approved";
  if (status === "voided") return "Voided";
  return status;
}

export function expenseSourceLabel(source: string): string {
  if (source === "manual") return "Manual";
  if (source === "recurring") return "Recurring";
  if (source === "meta_import") return "Meta import";
  if (source === "auto_tax") return "SadaPay tax";
  if (source === "courier_settlement") return "Courier statement";
  if (source === "sheet_import") return "Sheet import";
  return source;
}

export function expenseStatusClass(status: string): string {
  if (status === "approved") return "badge ok";
  if (status === "voided") return "badge warn";
  return "badge";
}

// Hash of the receipt name and reference. File bytes are not stored in this step.
export function expenseMetadataSha256(fileName: string, receiptRef: string): string {
  return createHash("sha256").update(`metadata\n${fileName}\n${receiptRef}`).digest("hex");
}

export type ExpenseListFilters = {
  q: string | null;
  status: ExpenseStatus | null;
  category: string | null;
  month: string | null;
};

function firstParam(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").trim();
}

function isStatus(value: string): value is ExpenseStatus {
  return (EXPENSE_STATUSES as readonly string[]).includes(value);
}

export function parseExpenseFilters(
  params: Record<string, string | string[] | undefined>,
): ExpenseListFilters {
  const statusRaw = firstParam(params.status);
  const category = firstParam(params.category).toUpperCase();
  const month = firstParam(params.month);
  const q = firstParam(params.q);
  return {
    q: q === "" ? null : q,
    status: isStatus(statusRaw) ? statusRaw : null,
    category: /^[A-Z][A-Z0-9_]*$/.test(category) ? category : null,
    month: /^\d{4}-\d{2}$/.test(month) ? month : null,
  };
}

export function hasExpenseFilters(filters: ExpenseListFilters): boolean {
  return filters.q !== null || filters.status !== null || filters.category !== null || filters.month !== null;
}

const PG_MESSAGE =
  /^(an acting user|only an owner|the approver|SadaPay|the SadaPay|a submitted expense|charges on a COD|this source|this Meta|an expense|the expense|a void|this expense|only a draft|only a submitted|only an approved|a rejection|a reversal|a lot link|that category|the amount|an expense needs|pick an active|that courier|that template|a template|the due day|a receipt|unknown expense|a sheet row|a Meta Ads|that category name|that category code|a category needs)/i;

export function expenseError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user") || err.message.includes("Run migrations")) return err.message;
  const code = "code" in err ? String(err.code) : "";
  const first = (err.message.split("\n")[0] ?? "").replace(/^error:\s*/i, "");
  if (code === "55000" || PG_MESSAGE.test(first)) return first;
  if (code === "23505") return "That row is already stored.";
  if (code === "23514") return "That value is not allowed.";
  return "Could not save. Check the form and try again.";
}
