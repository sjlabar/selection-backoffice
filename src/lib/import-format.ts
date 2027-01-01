export function areaLabel(area: string): string {
  if (area === "skus_products") return "SKUs / products";
  if (area === "orders") return "Orders";
  if (area === "shipments") return "Shipments";
  if (area === "returns") return "Returns";
  if (area === "opening_stock") return "Opening stock";
  if (area === "courier_payments") return "Courier payments";
  if (area === "parties_bills") return "Parties and bills";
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
  if (outcome === "applied") return mode === "dry_run" ? "Would apply" : "Applied";
  if (outcome === "review") return "Review";
  if (outcome === "error") return "Apply failed";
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
    case "apply_failed":
      return "Apply failed";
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
    case "cancel_pending_kept_open":
      return "Cancel pending, kept open";
    case "cancelled_merged":
      return "Cancelled (Merged)";
    case "amount_invalid":
      return "Amount invalid";
    case "amount_unknown":
      return "Sale amount unknown";
    case "replacement_parcel":
      return "Exchange, type unknown";
    case "qty_invalid":
      return "Qty invalid";
    case "qty_blank_or_zero":
      return "Qty blank or zero";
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
    case "duplicate_cn":
      return "Duplicate CN";
    case "unknown_courier":
      return "Courier not in the list";
    case "cn_without_courier":
      return "CN without a courier";
    case "missing_cn":
      return "Dispatched without a CN";
    case "hand_delivery_has_cn":
      return "Hand delivery has a CN";
    case "order_not_imported":
      return "Order not imported";
    case "order_already_shipped":
      return "Order already has a parcel";
    case "cn_pattern_warning":
      return "CN pattern warning";
    case "courier_without_cn":
      return "Courier without a CN";
    case "return_not_found":
      return "CN not found";
    case "incomplete_scan":
      return "Incomplete CN";
    case "duplicate_scan":
      return "Already received";
    case "return_condition_missing":
      return "Condition not on the sheet";
    case "delivered_conflict":
      return "Received while Delivered";
    case "courier_unmapped":
      return "Courier not in the list";
    case "cn_on_two_couriers":
      return "CN on two couriers";
    case "order_cn_mismatch":
      return "Order number does not match the CN";
    case "batch_missing":
      return "Batch missing";
    case "cn_missing":
      return "CN missing";
    case "repeat_unmatched_scan":
      return "Unmatched CN already queued";
    case "courier_mismatch":
      return "Courier does not match the CN";
    case "negative_qty":
      return "Negative quantity";
    case "blank_qty":
      return "Blank quantity";
    case "zero_qty":
      return "Zero quantity";
    case "non_numeric_qty":
      return "Not a whole number";
    case "mixed_cell":
      return "Mixed quantity cell";
    case "sku_not_matched":
      return "SKU not matched";
    case "duplicate_line":
      return "Duplicate SKU and location";
    case "not_counted":
      return "No count for this SKU";
    case "unknown_location":
      return "Unknown location";
    case "count_already_approved":
      return "Count already approved";
    case "duplicate_cod_paid":
      return "COD already paid";
    case "duplicate_line_in_file":
      return "Duplicate line in the file";
    case "cod_mismatch":
      return "COD differs from the shipment";
    case "unmatched_cn":
      return "CN not on a shipment";
    case "ambiguous_cn":
      return "CN matches more than one shipment";
    case "cn_pending_prepaid":
      return "Prepaid CN still pending";
    case "reverse_pickup":
      return "Order ref is another CN";
    default:
      return code;
  }
}
