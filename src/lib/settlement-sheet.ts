import { normalizeCn } from "@/lib/cn";
import { parseMoney, headerKey } from "@/lib/import-skus";
import { contentSha256 } from "@/lib/import-run";

export const STATEMENT_FORMATS = ["mnp", "leopards", "tcs", "postex", "trax"] as const;
export type StatementFormat = (typeof STATEMENT_FORMATS)[number];

export const FILE_KINDS = [
  "statement_summary",
  "statement_detail",
  "invoice_report",
  "payments_list",
  "other",
] as const;
export type SettlementFileKind = (typeof FILE_KINDS)[number];

export type LineType = "cod_payment" | "charge_only" | "return_charge" | "adjustment";

export type Amounts = {
  cod: string;
  delivery: string;
  fuel: string;
  gst: string;
  whtIncome: string;
  whtSales: string;
  codFee: string;
  returnCharge: string;
  other: string;
  net: string | null;
};

export type PlannedLine = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: "imported" | "imported_with_flag" | "review";
  issueCodes: string[];
  detail: string | null;
  cnRaw: string;
  cnNorm: string | null;
  orderRef: string;
  section: string;
  lineType: LineType;
  statusRaw: string;
  amounts: Amounts;
  cells: Record<string, string>;
};

export type CnMatch =
  | { kind: "matched"; expectedCod: string }
  | { kind: "unmatched"; reason: "no_shipment_for_cn" | "cn_pending_prepaid" | "reverse_pickup" }
  | { kind: "ambiguous" };

const ALIAS = {
  cn: ["consignment number", "consginment number", "tracking number", "cn", "cn#", "cn no", "cn number"],
  orderRef: ["order ref no", "order ref", "order ref number", "customer reference"],
  status: ["cn status", "delivery status", "status"],
  cod: ["cod amount", "cod"],
  delivery: ["shipping charges", "shipping chg", "net charges", "delivery charges", "delivery charge"],
  fuel: ["fuel surcharge", "fuel"],
  gst: ["gst"],
  whtIncome: ["income tax", "wht it 2%", "wht it", "wht.it 2%", "whit", "wht income tax"],
  whtSales: ["sales tax", "wht st 2%", "wht st", "whgst", "wht sales tax"],
  wth: ["wth tax", "wht tax"],
  codFee: ["deduction (4%)", "deduction", "cod fee"],
  returnCharge: ["return charges", "return charge"],
  other: ["other adjustment"],
  invoice: ["invoice amount"],
  net: ["net amount", "balance payable"],
  section: ["section"],
  reason: ["reason"],
  total: ["total"],
} as const;

type AliasName = keyof typeof ALIAS;

// Spreadsheet headers keep their words. Underscores from portal exports become spaces.
export function settlementHeaderKey(header: string): string {
  return headerKey(header).replace(/_/g, " ");
}

export function normalizeSettlementCn(raw: string | null | undefined): string | null {
  const base = normalizeCn(raw);
  if (!base) return null;
  const stripped = base.replace(/\.0$/u, "");
  return stripped.length === 0 ? null : stripped;
}

export function toPaisa(amount: string): number {
  const trimmed = amount.trim();
  const negative = trimmed.startsWith("-");
  const [whole, frac = ""] = trimmed.replace("-", "").split(".");
  const paisa = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return negative ? -paisa : paisa;
}

export function fromPaisa(paisa: number): string {
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  return `${negative ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function addMoney(left: string, right: string): string {
  return fromPaisa(toPaisa(left) + toPaisa(right));
}

// Line net as the statement balance view computes it. A printed net, when the
// file has one, is stored separately and is not forced to equal this.
export function lineNet(amounts: Amounts): string {
  const paisa =
    toPaisa(amounts.cod) -
    toPaisa(amounts.delivery) -
    toPaisa(amounts.fuel) -
    toPaisa(amounts.gst) -
    toPaisa(amounts.whtIncome) -
    toPaisa(amounts.whtSales) -
    toPaisa(amounts.codFee) -
    toPaisa(amounts.returnCharge) +
    toPaisa(amounts.other);
  return fromPaisa(paisa);
}

// PKR 1 is not a mismatch. PKR 1.01 is. Bank matching does not use this rule.
export function codAmountsDiffer(collected: string, expected: string): boolean {
  return Math.abs(toPaisa(collected) - toPaisa(expected)) > 100;
}

export function expectedBank(netPayable: string, adjustmentSum: string): string {
  return fromPaisa(toPaisa(netPayable) + toPaisa(adjustmentSum));
}

export function bankCheck(
  netPayable: string,
  adjustmentSum: string,
  bankReceived: string,
  linked: boolean,
): "not_linked" | "bank_matched" | "bank_difference_flagged" {
  if (!linked) return "not_linked";
  if (toPaisa(bankReceived) === toPaisa(expectedBank(netPayable, adjustmentSum))) return "bank_matched";
  return "bank_difference_flagged";
}

export function detectStatementFormat(headers: string[]): StatementFormat | null {
  const keys = new Set(headers.map(settlementHeaderKey));
  const has = (...names: string[]) => names.some((name) => keys.has(name));
  if (has("tracking number") && has("deduction (4%)", "deduction")) return "postex";
  if (has("consginment number", "balance payable", "whgst", "whit", "shipping chg")) return "tcs";
  if (has("section", "wht it 2%", "wht it", "wht.it 2%", "gross collected", "billed weight", "net charges")) {
    return "leopards";
  }
  if (has("consignment number") && has("shipping charges", "income tax", "wth tax", "order ref no")) return "mnp";
  if (has("delivery charges") && has("wht income tax", "return charges", "fuel surcharge")) return "trax";
  return null;
}

export function isStatementFormat(value: string): value is StatementFormat {
  return (STATEMENT_FORMATS as readonly string[]).includes(value);
}

export function isFileKind(value: string): value is SettlementFileKind {
  return (FILE_KINDS as readonly string[]).includes(value);
}

export function fileSourceKey(accountNo: string, statementRef: string, fileKind: SettlementFileKind): string {
  return `${accountNo}:${statementRef}:${fileKind}`;
}

export function lineSourceKey(statementRef: string, cnNorm: string, lineType: LineType, section: string): string {
  return `${statementRef}:${cnNorm}:${lineType}:${section}`;
}

function columnIndex(headers: string[]): Map<AliasName, number> {
  const found = new Map<AliasName, number>();
  headers.forEach((header, index) => {
    const key = settlementHeaderKey(header);
    for (const name of Object.keys(ALIAS) as AliasName[]) {
      if (found.has(name)) continue;
      if ((ALIAS[name] as readonly string[]).includes(key)) found.set(name, index);
    }
  });
  return found;
}

function cell(row: string[], columns: Map<AliasName, number>, name: AliasName): string {
  const index = columns.get(name);
  if (index === undefined) return "";
  return (row[index] ?? "").trim();
}

function component(raw: string): { ok: true; amount: string } | { ok: false } {
  if (raw.trim() === "") return { ok: true, amount: "0.00" };
  const parsed = parseMoney(raw);
  if (!parsed.ok) return { ok: false };
  return { ok: true, amount: parsed.amount };
}

function signed(raw: string): { ok: true; amount: string } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, amount: "0.00" };
  const negative = trimmed.startsWith("-");
  const parsed = parseMoney(negative ? trimmed.slice(1) : trimmed);
  if (!parsed.ok) return { ok: false };
  return { ok: true, amount: negative ? `-${parsed.amount}` : parsed.amount };
}

function normalizeSection(raw: string): string {
  const key = settlementHeaderKey(raw);
  if (key === "" ) return "detail";
  if (key === "cod" || key.startsWith("cod ")) return "cod";
  if (key.startsWith("billed") || key === "charges") return "billed";
  if (key.startsWith("adjust")) return "adjustment";
  if (key.startsWith("return")) return "return";
  const slug = key.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return slug.slice(0, 40) || "detail";
}

function lineTypeFor(section: string, amounts: Amounts, reason: string): LineType {
  if (toPaisa(amounts.cod) > 0) return "cod_payment";
  const reasonReturn = reason.toLowerCase().includes("return");
  if (section === "return" || toPaisa(amounts.returnCharge) > 0 || (section === "adjustment" && reasonReturn)) {
    return "return_charge";
  }
  if (section === "adjustment") return "adjustment";
  return "charge_only";
}

function zeroAmounts(): Amounts {
  return {
    cod: "0.00",
    delivery: "0.00",
    fuel: "0.00",
    gst: "0.00",
    whtIncome: "0.00",
    whtSales: "0.00",
    codFee: "0.00",
    returnCharge: "0.00",
    other: "0.00",
    net: null,
  };
}

export function planSettlementLines(input: {
  headers: string[];
  rows: { sheetRow: number; cells: Record<string, string> }[];
  format: StatementFormat;
  statementRef: string;
  existingCodPaid: ReadonlySet<string>;
}): { ok: true; lines: PlannedLine[] } | { ok: false; error: string } {
  const columns = columnIndex(input.headers);
  if (!columns.has("cn")) {
    return { ok: false, error: `The ${input.format} file has no CN column.` };
  }

  const lines: PlannedLine[] = [];
  const seenKeys = new Set<string>();
  const codPaid = new Set(input.existingCodPaid);

  for (const row of input.rows) {
    const values = input.headers.map((header) => row.cells[header] ?? "");
    const cnRaw = cell(values, columns, "cn");
    const cnNorm = normalizeSettlementCn(cnRaw);
    const orderRef = cell(values, columns, "orderRef");
    const statusRaw = cell(values, columns, "status");
    const section = normalizeSection(cell(values, columns, "section"));
    const reason = cell(values, columns, "reason");
    const parsed = readAmounts(values, columns, section, reason);
    const base: PlannedLine = {
      sheetRow: row.sheetRow,
      sourceKey: "",
      contentSha256: contentSha256(row.cells),
      outcome: "imported",
      issueCodes: [],
      detail: null,
      cnRaw,
      cnNorm,
      orderRef,
      section,
      lineType: parsed.ok ? lineTypeFor(section, parsed.amounts, reason) : "charge_only",
      statusRaw,
      amounts: parsed.ok ? parsed.amounts : zeroAmounts(),
      cells: row.cells,
    };

    if (!cnNorm) {
      base.outcome = "review";
      base.issueCodes = ["cn_missing"];
      base.detail = "This row has no CN. It was not imported.";
      base.sourceKey = `${input.statementRef}:row:${row.sheetRow}:cn_missing`;
      lines.push(base);
      continue;
    }
    if (!parsed.ok) {
      base.outcome = "review";
      base.issueCodes = ["amount_invalid"];
      base.detail = "An amount on this row is not a PKR figure. The row was not imported.";
      base.sourceKey = `${input.statementRef}:${cnNorm}:row:${row.sheetRow}:amount_invalid`;
      lines.push(base);
      continue;
    }

    base.lineType = lineTypeFor(section, parsed.amounts, reason);
    base.amounts = parsed.amounts;
    base.sourceKey = lineSourceKey(input.statementRef, cnNorm, base.lineType, section);

    if (seenKeys.has(base.sourceKey)) {
      base.outcome = "review";
      base.issueCodes = ["duplicate_line_in_file"];
      base.detail = "This CN is already on an earlier row of this file for the same line. The row was not imported.";
      base.sourceKey = `${base.sourceKey}:row:${row.sheetRow}`;
      lines.push(base);
      continue;
    }
    seenKeys.add(base.sourceKey);

    if (base.lineType === "cod_payment" && toPaisa(base.amounts.cod) > 0 && codPaid.has(cnNorm)) {
      base.outcome = "review";
      base.issueCodes = ["duplicate_cod_paid"];
      base.detail =
        "This CN already has a COD payment. A CN is not marked COD-paid twice. The row was not imported.";
      lines.push(base);
      continue;
    }
    if (base.lineType === "cod_payment" && toPaisa(base.amounts.cod) > 0) codPaid.add(cnNorm);
    lines.push(base);
  }

  return { ok: true, lines };
}

function readAmounts(
  values: string[],
  columns: Map<AliasName, number>,
  section: string,
  reason: string,
): { ok: true; amounts: Amounts } | { ok: false } {
  const cod = component(cell(values, columns, "cod"));
  const delivery = component(cell(values, columns, "delivery"));
  const fuel = component(cell(values, columns, "fuel"));
  const gst = component(cell(values, columns, "gst"));
  const whtIncome = component(cell(values, columns, "whtIncome"));
  const whtSales = component(cell(values, columns, "whtSales"));
  const wth = component(cell(values, columns, "wth"));
  const codFee = component(cell(values, columns, "codFee"));
  const returnCharge = component(cell(values, columns, "returnCharge"));
  const other = signed(cell(values, columns, "other"));
  const invoice = component(cell(values, columns, "invoice"));
  const total = signed(cell(values, columns, "total"));
  const netRaw = cell(values, columns, "net");
  if (
    !cod.ok ||
    !delivery.ok ||
    !fuel.ok ||
    !gst.ok ||
    !whtIncome.ok ||
    !whtSales.ok ||
    !wth.ok ||
    !codFee.ok ||
    !returnCharge.ok ||
    !other.ok ||
    !invoice.ok ||
    !total.ok
  ) {
    return { ok: false };
  }

  let net: string | null = null;
  if (netRaw !== "") {
    const parsedNet = signed(netRaw);
    if (!parsedNet.ok) return { ok: false };
    net = parsedNet.amount;
  }

  let whtIncomeAmount = whtIncome.amount;
  if (toPaisa(whtIncome.amount) === 0 && toPaisa(whtSales.amount) === 0 && toPaisa(wth.amount) > 0) {
    whtIncomeAmount = wth.amount;
  }
  let deliveryAmount = delivery.amount;
  if (toPaisa(delivery.amount) === 0 && toPaisa(invoice.amount) > 0) deliveryAmount = invoice.amount;

  let returnAmount = returnCharge.amount;
  let otherAmount = other.amount;
  const componentsBlank =
    toPaisa(deliveryAmount) === 0 &&
    toPaisa(fuel.amount) === 0 &&
    toPaisa(gst.amount) === 0 &&
    toPaisa(returnAmount) === 0 &&
    toPaisa(otherAmount) === 0 &&
    toPaisa(total.amount) !== 0;
  if (componentsBlank && (section === "adjustment" || section === "return")) {
    const reasonReturn = reason.toLowerCase().includes("return") || section === "return";
    if (reasonReturn) returnAmount = fromPaisa(Math.abs(toPaisa(total.amount)));
    else otherAmount = total.amount;
  }

  return {
    ok: true,
    amounts: {
      cod: cod.amount,
      delivery: deliveryAmount,
      fuel: fuel.amount,
      gst: gst.amount,
      whtIncome: whtIncomeAmount,
      whtSales: whtSales.amount,
      codFee: codFee.amount,
      returnCharge: returnAmount,
      other: otherAmount,
      net,
    },
  };
}

const ISSUE_DETAIL: Record<string, string> = {
  unmatched_cn: "No shipment has this CN for this courier. The line is on the unmatched list.",
  cn_pending_prepaid: "A prepaid parcel for this courier still has no CN. The line is on the unmatched list.",
  reverse_pickup: "The order ref is another CN. The line is on the unmatched list.",
  ambiguous_cn: "This CN matches more than one shipment. The line is on the unmatched list.",
  cod_mismatch:
    "COD on the statement differs from the shipment by more than PKR 1. The line stays for review and does not become Remitted on its own.",
};

export function annotateMatch(line: PlannedLine, match: CnMatch): PlannedLine {
  if (line.outcome === "review") return line;
  if (match.kind === "matched") {
    const issues = [...line.issueCodes];
    let outcome = line.outcome;
    if (line.lineType === "cod_payment" && codAmountsDiffer(line.amounts.cod, match.expectedCod)) {
      issues.push("cod_mismatch");
      outcome = "imported_with_flag";
    }
    return {
      ...line,
      outcome,
      issueCodes: issues,
      detail: issues.includes("cod_mismatch") ? ISSUE_DETAIL.cod_mismatch : line.detail,
    };
  }
  const code =
    match.kind === "ambiguous"
      ? "ambiguous_cn"
      : match.reason === "no_shipment_for_cn"
        ? "unmatched_cn"
        : match.reason;
  return {
    ...line,
    outcome: "imported_with_flag",
    issueCodes: [...line.issueCodes, code],
    detail: ISSUE_DETAIL[code] ?? line.detail,
  };
}

export function sumImported(lines: PlannedLine[], pick: (line: PlannedLine) => string): string {
  return fromPaisa(
    lines
      .filter((line) => line.outcome !== "review")
      .reduce((total, line) => total + toPaisa(pick(line)), 0),
  );
}
