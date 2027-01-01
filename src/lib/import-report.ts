// Shared shape of an import report. The run row stores this as jsonb.

export type ImportMode = "dry_run" | "apply";

export type RowOutcome = "imported" | "imported_with_flag" | "unchanged" | "changed" | "applied" | "review" | "error";

// A row that is in the software already, or that this run writes.
export function outcomeLanded(outcome: RowOutcome | "no_parcel"): boolean {
  return (
    outcome === "imported" ||
    outcome === "imported_with_flag" ||
    outcome === "unchanged" ||
    outcome === "changed" ||
    outcome === "applied"
  );
}

export const ORDER_STATUS_KEYS = [
  "placed",
  "confirmed",
  "dispatched",
  "delivered",
  "returned",
  "cancelled",
  "unmapped",
] as const;

export type OrderStatusKey = (typeof ORDER_STATUS_KEYS)[number];

export type OrderStatusCounts = Record<OrderStatusKey, number>;

export function emptyOrderStatusCounts(): OrderStatusCounts {
  return {
    placed: 0,
    confirmed: 0,
    dispatched: 0,
    delivered: 0,
    returned: 0,
    cancelled: 0,
    unmapped: 0,
  };
}

export function orderStatusKey(status: string | null): OrderStatusKey {
  if (status && (ORDER_STATUS_KEYS as readonly string[]).includes(status)) return status as OrderStatusKey;
  return "unmapped";
}

export type SourceGap = {
  source_key: string;
  amount_pkr: string;
};

// File totals, plus the part this run does not leave in the software.
// The cutover screen compares these with live queries.
export type OrderSourceSummary = {
  rows_read: number;
  orders_by_status: OrderStatusCounts;
  expected_by_status: OrderStatusCounts;
  gap_keys_by_status: Record<OrderStatusKey, string[]>;
  sale_pkr: string;
  expected_sale_pkr: string;
  cod_pkr: string;
  expected_cod_pkr: string;
  sale_gap: SourceGap[];
  cod_gap: SourceGap[];
};

export type ShipmentCourierSummary = {
  courier: string;
  count: number;
  expected: number;
  gap_keys: { source_key: string; order_no: string | null }[];
};

export type ShipmentSourceSummary = {
  rows_read: number;
  by_courier: ShipmentCourierSummary[];
};

export type ReturnSourceSummary = {
  rows_read: number;
  scans: number;
  expected_scans: number;
  receipts: number;
  expected_receipts: number;
  not_found: number;
  expected_not_found: number;
  orders_marked_returned: number;
  scan_gap_keys: string[];
  receipt_gap_keys: string[];
  not_found_gap_keys: string[];
};

export type OpeningSourceLine = {
  sku: string;
  sku_code: string | null;
  location: string;
  quantity: number | null;
  disposition: "opening" | "review" | "adjustment" | "matched";
  source_key: string;
  issue_codes: string[];
};

export type OpeningSourceSummary = {
  rows_read: number;
  lines: OpeningSourceLine[];
};

export type ImportReviewRow = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  skuCode: string | null;
  issueCodes: string[];
  detail: string | null;
  sku: string;
  quantity: string;
  cost: string;
};

export type SkuImportChecks = {
  blank_or_missing: number;
  bad_format: number;
  mixed_colour_numbering: number;
  cost_missing: number;
  cost_invalid: number;
  duplicate_sku_in_file: number;
  changed_since_last_import: number;
  sku_already_exists: number;
};

export type SkuImportReport = {
  area: "skus_products";
  quantityNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    applied: number;
    review: number;
    error: number;
  };
  totals: {
    cost_pkr_source: string;
    cost_pkr_would_import: string;
    quantity_pieces_source: string;
    quantity_rows_blank: number;
    quantity_rows_negative: number;
    quantity_rows_not_numeric: number;
  };
  checks: SkuImportChecks;
  reviewRows: ImportReviewRow[];
};

export const QUANTITY_NOTE =
  "Quantity on this sheet is kept in the report for the later opening-stock import. This import writes no stock movement.";

export function emptyChecks(): SkuImportChecks {
  return {
    blank_or_missing: 0,
    bad_format: 0,
    mixed_colour_numbering: 0,
    cost_missing: 0,
    cost_invalid: 0,
    duplicate_sku_in_file: 0,
    changed_since_last_import: 0,
    sku_already_exists: 0,
  };
}

export function isSkuImportReport(value: unknown): value is SkuImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<SkuImportReport>;
  return report.area === "skus_products" && Array.isArray(report.reviewRows) && report.outcomes !== undefined;
}

export type OrderImportKind = "orders" | "manual";

export type OrderImportChecks = {
  order_no_missing: number;
  duplicate_order_in_file: number;
  duplicate_order_row: number;
  order_already_exists: number;
  phone_not_normalisable: number;
  status_unmapped: number;
  status_booked_or_pending: number;
  cancel_pending_kept_open: number;
  cancelled_merged: number;
  amount_invalid: number;
  amount_unknown: number;
  replacement_parcel: number;
  qty_invalid: number;
  qty_blank_or_zero: number;
  qty_sku_mismatch: number;
  date_invalid: number;
  channel_unknown: number;
  payment_mode_blank: number;
  payment_mode_unknown: number;
  payment_status_unmapped: number;
  shopify_id_invalid: number;
  sku_blank_or_missing: number;
  sku_bad_format: number;
  sku_not_in_master: number;
  cod_sheet_differs: number;
  advance_on_cod: number;
  cost_invalid: number;
  changed_since_last_import: number;
  human_edited: number;
  missing_from_sheet: number;
  old_business: number;
};

export type OrderReviewRow = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  orderNo: string | null;
  issueCodes: string[];
  detail: string | null;
  phone: string;
  sku: string;
  sale: string;
  courier: string;
  cn: string;
};

export type OrderParcel = {
  sourceKey: string;
  orderNo: string | null;
  courier: string;
  cn: string;
};

export type OrderImportReport = {
  area: "orders";
  kind: OrderImportKind;
  courierNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    applied: number;
    skipped_for_review: number;
    review: number;
    error: number;
  };
  totals: {
    sale_pkr_source: string;
    sale_pkr_would_import: string;
    cod_pkr_source: string;
    cod_pkr_would_import: string;
    pieces_source: number;
    pieces_would_import: number;
  };
  checks: OrderImportChecks;
  reviewRows: OrderReviewRow[];
  parcels: OrderParcel[];
  source_summary?: OrderSourceSummary;
};

export const COURIER_NOTE =
  "Courier and CN stay in this report and in the source hash for the shipments import. This run does not create shipments, tracking events, or stock movements.";

export function emptyOrderChecks(): OrderImportChecks {
  return {
    order_no_missing: 0,
    duplicate_order_in_file: 0,
    duplicate_order_row: 0,
    order_already_exists: 0,
    phone_not_normalisable: 0,
    status_unmapped: 0,
    status_booked_or_pending: 0,
    cancel_pending_kept_open: 0,
    cancelled_merged: 0,
    amount_invalid: 0,
    amount_unknown: 0,
    replacement_parcel: 0,
    qty_invalid: 0,
    qty_blank_or_zero: 0,
    qty_sku_mismatch: 0,
    date_invalid: 0,
    channel_unknown: 0,
    payment_mode_blank: 0,
    payment_mode_unknown: 0,
    payment_status_unmapped: 0,
    shopify_id_invalid: 0,
    sku_blank_or_missing: 0,
    sku_bad_format: 0,
    sku_not_in_master: 0,
    cod_sheet_differs: 0,
    advance_on_cod: 0,
    cost_invalid: 0,
    changed_since_last_import: 0,
    human_edited: 0,
    missing_from_sheet: 0,
    old_business: 0,
  };
}

export function isOrderImportReport(value: unknown): value is OrderImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<OrderImportReport>;
  return report.area === "orders" && Array.isArray(report.reviewRows) && Array.isArray(report.parcels) && report.outcomes !== undefined;
}

export type ShipmentImportChecks = {
  duplicate_cn: number;
  unknown_courier: number;
  cn_without_courier: number;
  missing_cn: number;
  hand_delivery_has_cn: number;
  order_not_imported: number;
  order_already_shipped: number;
  cn_pattern_warning: number;
  changed_since_last_import: number;
  no_parcel: number;
  courier_without_cn: number;
  cn_locked: number;
  human_edited: number;
  missing_from_sheet: number;
};

export type ShipmentReviewRow = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  orderNo: string | null;
  issueCodes: string[];
  detail: string | null;
  courier: string;
  cn: string;
  courierStatusRaw: string;
};

export type ShipmentImportReport = {
  area: "shipments";
  kind: OrderImportKind;
  stockNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    applied: number;
    skipped_for_review: number;
    review: number;
    error: number;
    no_parcel: number;
  };
  totals: {
    cod_pkr_source: string;
    cod_pkr_would_import: string;
    shipments_would_import: number;
  };
  checks: ShipmentImportChecks;
  reviewRows: ShipmentReviewRow[];
  source_summary?: ShipmentSourceSummary;
};

export const SHIPMENT_STOCK_NOTE =
  "History import sets the shipment status directly and records booking source import. It does not hand over a loadsheet and posts no stock movement.";

export function emptyShipmentChecks(): ShipmentImportChecks {
  return {
    duplicate_cn: 0,
    unknown_courier: 0,
    cn_without_courier: 0,
    missing_cn: 0,
    hand_delivery_has_cn: 0,
    order_not_imported: 0,
    order_already_shipped: 0,
    cn_pattern_warning: 0,
    changed_since_last_import: 0,
    no_parcel: 0,
    courier_without_cn: 0,
    cn_locked: 0,
    human_edited: 0,
    missing_from_sheet: 0,
  };
}

export function isShipmentImportReport(value: unknown): value is ShipmentImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<ShipmentImportReport>;
  return report.area === "shipments" && Array.isArray(report.reviewRows) && report.outcomes !== undefined;
}

export type ReturnImportChecks = {
  return_not_found: number;
  incomplete_scan: number;
  duplicate_scan: number;
  return_condition_missing: number;
  delivered_conflict: number;
  courier_unmapped: number;
  cn_on_two_couriers: number;
  order_cn_mismatch: number;
  batch_missing: number;
  cn_missing: number;
  date_invalid: number;
  changed_since_last_import: number;
  repeat_unmatched_scan: number;
  courier_mismatch: number;
};

export type ReturnReviewRow = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  orderNo: string | null;
  issueCodes: string[];
  detail: string | null;
  batchNo: string;
  courier: string;
  cn: string;
};

export type ReturnImportReport = {
  area: "returns";
  stockNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    applied: number;
    review: number;
    error: number;
  };
  totals: {
    scans_read: number;
    receipts_would_import: number;
    queue_would_open: number;
    orders_would_mark_returned: number;
  };
  checks: ReturnImportChecks;
  reviewRows: ReturnReviewRow[];
  source_summary?: ReturnSourceSummary;
};

export const RETURN_STOCK_NOTE =
  "History import writes batches, scans, and receipts for matched CNs. Condition was not on the sheet, so the lines wait and post no stock. Courier-returned parcels with no scan row are not given a receipt.";

export function emptyReturnChecks(): ReturnImportChecks {
  return {
    return_not_found: 0,
    incomplete_scan: 0,
    duplicate_scan: 0,
    return_condition_missing: 0,
    delivered_conflict: 0,
    courier_unmapped: 0,
    cn_on_two_couriers: 0,
    order_cn_mismatch: 0,
    batch_missing: 0,
    cn_missing: 0,
    date_invalid: 0,
    changed_since_last_import: 0,
    repeat_unmatched_scan: 0,
    courier_mismatch: 0,
  };
}

export function isReturnImportReport(value: unknown): value is ReturnImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<ReturnImportReport>;
  return report.area === "returns" && Array.isArray(report.reviewRows) && report.outcomes !== undefined;
}

export type OpeningStockChecks = {
  negative_qty: number;
  blank_qty: number;
  zero_qty: number;
  non_numeric_qty: number;
  mixed_cell: number;
  sku_not_matched: number;
  duplicate_line: number;
  not_counted: number;
  unknown_location: number;
  opening: number;
  adjustment: number;
  matched: number;
  changed_since_last_import: number;
};

export type OpeningStockLine = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  disposition: "opening" | "review" | "adjustment" | "matched";
  issueCodes: string[];
  detail: string | null;
  sku: string;
  skuCode: string | null;
  location: string;
  quantity: string;
  onHand: number | null;
  difference: number | null;
};

export type OpeningStockReport = {
  area: "opening_stock";
  stockNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    applied: number;
    review: number;
    error: number;
  };
  totals: {
    pieces_opening: number;
    pieces_adjustment_difference: number;
    not_counted: number;
  };
  checks: OpeningStockChecks;
  lines: OpeningStockLine[];
  source_summary?: OpeningSourceSummary;
};

export const OPENING_STOCK_NOTE =
  "Apply saves a submitted count and does not post stock. A manager or the owner approves it. Approval posts one opening balance per SKU and location. If that SKU and location already has movements, the difference waits for adjustment approval instead of a second opening. Open opening-review rows block Shopify stock sync. This import does not call Shopify.";

export function emptyOpeningChecks(): OpeningStockChecks {
  return {
    negative_qty: 0,
    blank_qty: 0,
    zero_qty: 0,
    non_numeric_qty: 0,
    mixed_cell: 0,
    sku_not_matched: 0,
    duplicate_line: 0,
    not_counted: 0,
    unknown_location: 0,
    opening: 0,
    adjustment: 0,
    matched: 0,
    changed_since_last_import: 0,
  };
}

export function isOpeningStockReport(value: unknown): value is OpeningStockReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<OpeningStockReport>;
  return report.area === "opening_stock" && Array.isArray(report.lines) && report.outcomes !== undefined;
}

export type SettlementGap = {
  source_key: string;
  net_pkr: string;
  cod_pkr: string;
};

export type SettlementSourceSummary = {
  statement_ref: string;
  account_no: string;
  courier_code: string;
  rows_read: number;
  statements: number;
  expected_statements: number;
  lines: number;
  expected_lines: number;
  net_pkr: string;
  expected_net_pkr: string;
  cod_pkr: string;
  expected_cod_pkr: string;
  line_gap: SettlementGap[];
};

export type SettlementImportChecks = {
  unmatched: number;
  ambiguous: number;
  cod_mismatch: number;
  duplicate_cod_paid: number;
  duplicate_line_in_file: number;
  amount_invalid: number;
  cn_missing: number;
  cn_pending_prepaid: number;
  reverse_pickup: number;
};

export type SettlementReviewRow = {
  sheetRow: number;
  sourceKey: string;
  outcome: RowOutcome;
  cn: string;
  lineType: string;
  issueCodes: string[];
  detail: string | null;
  cod: string;
  net: string;
};

export type SettlementImportReport = {
  area: "courier_payments";
  courier: string;
  accountNo: string;
  statementRef: string;
  portalNote: string;
  outcomes: {
    imported: number;
    imported_with_flag: number;
    unchanged: number;
    changed: number;
    review: number;
    error: number;
  };
  totals: {
    cod_pkr_source: string;
    cod_pkr_would_import: string;
    net_pkr_source: string;
    net_pkr_would_import: string;
    lines_source: number;
    lines_would_import: number;
    adjustments_pkr: string;
  };
  checks: SettlementImportChecks;
  reviewRows: SettlementReviewRow[];
  source_summary: SettlementSourceSummary;
};

export const SETTLEMENT_PORTAL_NOTE =
  "This import reads a local file. It does not connect to a courier portal. The same file is rejected. A second COD payment for one CN is not imported. Remitted is a later mark on the statement, and only for a matched COD line whose amount is within PKR 1 of the shipment.";

export function emptySettlementChecks(): SettlementImportChecks {
  return {
    unmatched: 0,
    ambiguous: 0,
    cod_mismatch: 0,
    duplicate_cod_paid: 0,
    duplicate_line_in_file: 0,
    amount_invalid: 0,
    cn_missing: 0,
    cn_pending_prepaid: 0,
    reverse_pickup: 0,
  };
}

export function isSettlementImportReport(value: unknown): value is SettlementImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<SettlementImportReport>;
  return report.area === "courier_payments" && report.source_summary !== undefined && Array.isArray(report.reviewRows);
}
