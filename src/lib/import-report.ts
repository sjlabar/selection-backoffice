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
