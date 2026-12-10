export function areaLabel(area: string): string {
  if (area === "skus_products") return "SKUs / products";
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
    default:
      return code;
  }
}
