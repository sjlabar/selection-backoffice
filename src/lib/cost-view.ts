// Bill-line cost, lot cost, SKU cost, and margins. Owner only.
// Non-owner responses drop these keys so they are not rendered or sent on.

export const COST_FIELDS = [
  "unit_cost",
  "unit_cost_snapshot",
  "line_profit",
  "margin_pct",
  "lot_cost_total",
  "typed_value_all",
  "typed_value_approved",
  "difference",
  "difference_pct",
  "sku_cost",
] as const;

export type CostField = (typeof COST_FIELDS)[number];

export function omitCostFields<T extends object>(row: T, includeCost: boolean): T {
  if (includeCost) return row;
  const copy = { ...row } as T & Record<string, unknown>;
  for (const key of COST_FIELDS) {
    delete copy[key];
  }
  return copy;
}

export function omitCostFromList<T extends object>(rows: readonly T[], includeCost: boolean): T[] {
  return rows.map((row) => omitCostFields(row, includeCost));
}
