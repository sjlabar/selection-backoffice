export const LOT_STAGES = [
  "fabric",
  "printing",
  "embroidery",
  "cutting",
  "dhobi",
  "suiting",
  "packing",
] as const;

export type LotStage = (typeof LOT_STAGES)[number];

export const LOT_COST_TYPES = [
  "printing",
  "embroidery",
  "cutting",
  "dhobi",
  "suiting",
  "packing",
  "other",
] as const;

export type LotCostType = (typeof LOT_COST_TYPES)[number];

export const LOT_UNITS = ["meters", "pcs"] as const;

export type LotUnit = (typeof LOT_UNITS)[number];

export const PRODUCTION_DOC_KINDS = ["fabric_purchase", "lot_charge", "supplier_payment"] as const;

export type ProductionDocKind = (typeof PRODUCTION_DOC_KINDS)[number];

export const PRODUCTION_ACTIONS = ["submit", "send_back", "approve", "void"] as const;

export type ProductionAction = (typeof PRODUCTION_ACTIONS)[number];

const STAGE_LABEL: Record<string, string> = {
  fabric: "Fabric",
  printing: "Printing",
  embroidery: "Embroidery",
  cutting: "Cutting",
  dhobi: "Dhobi",
  suiting: "Suiting",
  packing: "Packing",
};

const COST_LABEL: Record<string, string> = {
  printing: "Printing",
  embroidery: "Embroidery",
  cutting: "Cutting",
  dhobi: "Dhobi",
  suiting: "Suiting",
  packing: "Packing",
  other: "Other",
};

export type LotListFilters = {
  q: string | null;
  late: boolean;
  cost: boolean;
  wastage: boolean;
};

export function stageLabel(stage: string | null): string {
  if (!stage) return "No stage in progress";
  return STAGE_LABEL[stage] ?? stage;
}

export function costTypeLabel(costType: string): string {
  return COST_LABEL[costType] ?? costType;
}

export function unitLabel(unit: string): string {
  if (unit === "meters") return "m";
  if (unit === "pcs") return "pcs";
  return unit;
}

export function isLotStage(value: string): value is LotStage {
  return (LOT_STAGES as readonly string[]).includes(value);
}

export function isLotCostType(value: string): value is LotCostType {
  return (LOT_COST_TYPES as readonly string[]).includes(value);
}

export function isLotUnit(value: string): value is LotUnit {
  return (LOT_UNITS as readonly string[]).includes(value);
}

export function isProductionDocKind(value: string): value is ProductionDocKind {
  return (PRODUCTION_DOC_KINDS as readonly string[]).includes(value);
}

export function isProductionAction(value: string): value is ProductionAction {
  return (PRODUCTION_ACTIONS as readonly string[]).includes(value);
}

function firstParam(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").trim();
}

export function parseLotFilters(params: Record<string, string | string[] | undefined>): LotListFilters {
  const q = firstParam(params.q);
  return {
    q: q === "" ? null : q,
    late: firstParam(params.late) === "1",
    cost: firstParam(params.cost) === "1",
    wastage: firstParam(params.wastage) === "1",
  };
}

export function hasLotFilters(filters: LotListFilters): boolean {
  return filters.q !== null || filters.late || filters.cost || filters.wastage;
}

export function productionPath(value: string, fallback: string): string {
  if (value === "/production" || value === "/production/fabric" || value === "/production/payables") {
    return value;
  }
  if (/^\/production\/[1-9][0-9]{0,18}$/.test(value)) return value;
  if (/^\/production\/[1-9][0-9]{0,18}\/packing$/.test(value)) return value;
  return fallback;
}

const PG_MESSAGE =
  /^(only an accountant|only a manager|only the owner|only an owner|the approver|the supplier|that fabric|that production|that lot|that packing|that purchase|that batch|that number|that SKU|this fabric|this invoice|this document|this batch|a lot|a stage|a date|a finished|a stocked|a void|a rejection|fabric needs|fabric is issued|meters issued|meters and the rate|the amount|the typed cost|the date|the batch|the packing|the warehouse|packed pieces|nothing was packed|stock goes in|stock the batch|stock would go below|this stock|only a draft|only a submitted|expected pieces|a stage quantity)/i;

export function productionError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user") || err.message.includes("Run migrations")) return err.message;
  const code = "code" in err ? String(err.code) : "";
  const first = (err.message.split("\n")[0] ?? "").replace(/^error:\s*/i, "");
  if (code === "55000" || PG_MESSAGE.test(first)) return first;
  if (code === "23505") return "That row is already stored.";
  if (code === "23514") return "That value is not allowed.";
  if (code === "23503") return "That link is not valid.";
  return "Could not save. Check the form and try again.";
}
