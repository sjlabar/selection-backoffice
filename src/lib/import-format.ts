export function areaLabel(area: string): string {
  if (area === "skus_products") return "SKUs / products";
  if (area === "orders") return "Orders";
  return area.replaceAll("_", " ");
}

export function modeLabel(mode: string): string {
  return mode === "apply" ? "Apply" : "Dry run";
}

export function statusLabel(status: string): string {
  if (status === "finished") return "Finished";
  if (status === "failed") return "Failed";
  if (status === "running") return "Running";
  return status;
}

export function outcomeLabel(outcome: string, mode: string): string {
  if (outcome === "imported") return mode === "dry_run" ? "Would import" : "Imported";
  if (outcome === "imported_with_flag") return mode === "dry_run" ? "Would import, flagged" : "Imported, flagged";
  if (outcome === "unchanged") return "Unchanged";
  if (outcome === "changed") return "Changed since last import";
  if (outcome === "review") return "Review";
  return outcome;
}

export function issueLabel(code: string): string {
  switch (code) {
    case "mixed_colour_numbering":
      return "Single colour and numbered colours";
    case "cost_missing":
      return "Cost missing";
    case "cost_invalid":
      return "Cost invalid";
    case "duplicate_sku_in_file":
      return "Duplicate SKU in the file";
    case "changed_since_last_import":
      return "Changed since last import";
    case "sku_already_exists":
      return "SKU already exists";
    case "blank_or_missing":
      return "Blank or SKU missing";
    case "bad_format":
      return "Bad SKU format";
    case "order_no_missing":
      return "Order number missing";
    case "duplicate_order_in_file":
      return "Duplicate in the file";
    case "duplicate_order_row":
      return "Same parcel on another row";
    case "order_already_exists":
      return "Order already exists";
    case "phone_not_normalisable":
      return "Phone not a mobile";
    case "status_unmapped":
      return "Status not mapped";
    case "status_booked_or_pending":
      return "Booked or Pending";
    case "amount_invalid":
      return "Amount invalid";
    case "qty_invalid":
      return "Qty invalid";
    case "qty_sku_mismatch":
      return "Qty does not match SKUs";
    case "date_invalid":
      return "Date invalid";
    case "channel_unknown":
      return "Source unknown";
    case "payment_mode_unknown":
      return "Payment mode unknown";
    case "payment_status_unmapped":
      return "Payment status not mapped";
    case "shopify_id_invalid":
      return "Shopify order id invalid";
    case "sku_blank_or_missing":
      return "Blank or SKU missing";
    case "sku_bad_format":
      return "Bad SKU format";
    case "sku_not_in_master":
      return "SKU not in the master";
    case "cod_sheet_differs":
      return "Sheet COD differs";
    case "advance_on_cod":
      return "Advance on a COD order";
    default:
      return code;
  }
}
