// Shared shape of an import report. The run row stores this as jsonb.

export type ImportMode = "dry_run" | "apply";

export type RowOutcome = "imported" | "imported_with_flag" | "unchanged" | "changed" | "review";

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
  amount_invalid: number;
  qty_invalid: number;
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
    amount_invalid: 0,
    qty_invalid: 0,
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
    old_business: 0,
  };
}

export function isOrderImportReport(value: unknown): value is OrderImportReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<OrderImportReport>;
  return report.area === "orders" && Array.isArray(report.reviewRows) && Array.isArray(report.parcels) && report.outcomes !== undefined;
}
