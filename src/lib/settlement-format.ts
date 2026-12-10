import { fromPaisa, toPaisa, type Amounts } from "@/lib/settlement-sheet";

export function settlementStatusLabel(status: string): string {
  if (status === "imported") return "Imported";
  if (status === "reconciled") return "Reconciled";
  if (status === "received") return "Received";
  if (status === "bank_matched") return "Bank matched";
  if (status === "voided") return "Voided";
  return status;
}

export function matchLabel(status: string): string {
  if (status === "matched") return "Matched";
  if (status === "unmatched") return "Unmatched";
  if (status === "ambiguous") return "Needs a person";
  if (status === "ignored") return "Ignored";
  return status;
}

export function lineTypeLabel(lineType: string): string {
  if (lineType === "cod_payment") return "COD payment";
  if (lineType === "charge_only") return "Charges only";
  if (lineType === "return_charge") return "Return charge";
  if (lineType === "adjustment") return "Adjustment";
  return lineType;
}

export function bankCheckLabel(check: string): string {
  if (check === "bank_matched") return "Bank matched";
  if (check === "bank_difference_flagged") return "Difference";
  if (check === "not_linked") return "Not linked";
  return check;
}

export function agingBucket(days: number | null): string {
  if (days === null) return "No date";
  if (days <= 10) return "0–10 days";
  if (days <= 20) return "11–20 days";
  if (days <= 30) return "21–30 days";
  return "31+ days";
}

export function chargeTotal(amounts: Pick<Amounts, "delivery" | "fuel" | "gst" | "whtIncome" | "whtSales" | "codFee" | "returnCharge">): string {
  return fromPaisa(
    toPaisa(amounts.delivery) +
      toPaisa(amounts.fuel) +
      toPaisa(amounts.gst) +
      toPaisa(amounts.whtIncome) +
      toPaisa(amounts.whtSales) +
      toPaisa(amounts.codFee) +
      toPaisa(amounts.returnCharge),
  );
}

const PG_MESSAGE = /^(an acting user|a voided statement|this statement|statement |the bank amount|the applied amount|applied amounts)/i;

export function settlementError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user")) return err.message;
  const code = "code" in err ? String(err.code) : "";
  const first = (err.message.split("\n")[0] ?? "").replace(/^error:\s*/i, "");
  if (code === "55000" || PG_MESSAGE.test(first)) return first;
  if (code === "23505" && first.includes("bank_receipts_ref_key")) {
    return "That bank reference is already stored.";
  }
  if (code === "23505") return "That row is already stored.";
  return "Could not save. Check the form and try again.";
}
