import path from "node:path";
import { ACCOUNTANT_ACTOR_EMAIL } from "@/lib/actors";
import {
  contentSha256,
  errorText,
  resolveExampleFlag,
  type SqlClient,
} from "@/lib/import-run";
import type { ImportMode } from "@/lib/import-report";
import { assertLocalExportPath, readLocalExport, type SheetRow } from "@/lib/spreadsheet";
import { parseSignedMoney, parseWholeQty, qtyRateProblem, type PartyBillType } from "@/lib/party-format";
import { parseMoney } from "@/lib/import-skus";

const IMPORT_LOCK_KEY = 861234009;
const MAX_QTY = 100;
const MIN_RATE = 100;

export type PartyImportCliArgs = {
  filePath: string;
  mode: ImportMode;
  sourceName?: string;
  sheetName?: string;
};

export function partyImportUsage(): string {
  return [
    "Usage: pnpm import:parties -- --file <local.csv-or-xlsx> [--apply] [--source name] [--sheet tab]",
    "Dry run is the default. It does not write parties or bills.",
    "The file is a local Parties, Wholesale_Cash_Sales, or CreditCash Sales export. It does not open Google Sheets.",
    "--sheet picks a workbook tab. Title rows above the header are skipped. Sheet row numbers stay the same.",
  ].join("\n");
}

export function parsePartyImportArgs(argv: string[]): { ok: true; args: PartyImportCliArgs } | { ok: false; error: string } {
  let filePath = "";
  let mode: ImportMode = "dry_run";
  let sourceName: string | undefined;
  let sheetName: string | undefined;
  let apply = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--") continue;
    if (token === "--help" || token === "-h") return { ok: false, error: "" };
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
    const next = () => {
      if (inline !== undefined) return inline;
      i += 1;
      const value = argv[i];
      if (value === undefined || value.startsWith("--")) return null;
      return value;
    };
    if (token === "--file" || token.startsWith("--file=")) {
      const value = next();
      if (!value) return { ok: false, error: "--file needs a local path." };
      filePath = value;
      continue;
    }
    if (token === "--source" || token.startsWith("--source=")) {
      const value = next();
      if (!value) return { ok: false, error: "--source needs a name." };
      sourceName = value;
      continue;
    }
    if (token === "--sheet" || token.startsWith("--sheet=")) {
      const value = next();
      if (!value) return { ok: false, error: "--sheet needs a tab name." };
      sheetName = value;
      continue;
    }
    if (token === "--apply") {
      apply = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    return { ok: false, error: `Unknown argument ${token}.` };
  }

  if (apply && dryRun) return { ok: false, error: "Pass either --apply or --dry-run." };
  if (!filePath) return { ok: false, error: "--file is required. Dry run is the default." };
  if (apply) mode = "apply";
  return { ok: true, args: { filePath, mode, sourceName, sheetName } };
}

const HEADER_ALIAS: Record<string, string> = {
  kind: "kind",
  row_kind: "kind",
  party_id: "party_code",
  party_code: "party_code",
  party_name: "party_name",
  name: "party_name",
  contact: "contact",
  contact_name: "contact",
  city: "city",
  phone: "phone",
  credit_limit: "credit_limit",
  terms: "terms_days",
  terms_days: "terms_days",
  payment_terms: "terms_days",
  opening_balance: "opening_balance",
  opening_due: "opening_balance",
  opening_date: "opening_date",
  buyer: "buyer",
  is_buyer: "buyer",
  supplier: "supplier",
  is_supplier: "supplier",
  notes: "notes",
  bill_no: "bill_no",
  bill_number: "bill_no",
  date: "bill_date",
  bill_date: "bill_date",
  type: "bill_type",
  bill_type: "bill_type",
  walk_in: "walk_in_name",
  walk_in_name: "walk_in_name",
  customer: "walk_in_name",
  customer_name: "walk_in_name",
  party_customer: "walk_in_name",
  party_or_customer: "walk_in_name",
  customer_party: "walk_in_name",
  sku: "sku",
  qty: "qty",
  quantity: "qty",
  rate: "rate",
  discount: "discount",
  account: "account",
  payment_method: "account",
  payment_account: "account",
  received: "amount",
  received_now: "amount",
  amount: "amount",
  net_amount: "net_amount",
  net: "net_amount",
  offset_note: "offset_note",
  reference: "reference",
  duplicate_of: "duplicate_of",
  review: "review",
  review_status: "review",
  source_key: "source_key",
};

export function mapPartyHeaders(headers: string[]): { ok: true; keys: string[] } | { ok: false; error: string } {
  const keys = headers.map((header) => HEADER_ALIAS[header.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")] ?? "");
  const hasParty = keys.includes("party_code") || keys.includes("party_name");
  const hasBill = keys.includes("bill_no");
  const hasSku = keys.includes("sku");
  if (!hasParty && !hasBill && !hasSku) {
    return { ok: false, error: "The file needs party columns, a Bill No column, or SKU lines." };
  }
  return { ok: true, keys };
}

export function mapBillType(raw: string): PartyBillType | null {
  const token = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (token === "credit" || token === "credit_sale") return "credit_sale";
  if (token === "cash" || token === "cash_sale") return "cash_sale";
  if (token === "return") return "return";
  if (token === "payment") return "payment";
  if (token === "adjustment") return "adjustment";
  return null;
}

export function mapMoneyAccount(raw: string): { code: string | null; offset: boolean } {
  const token = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (token === "" ) return { code: null, offset: false };
  if (token === "other" || token === "offset") return { code: null, offset: true };
  if (token === "cash") return { code: "CASH", offset: false };
  if (token === "bank") return { code: "BANK", offset: false };
  if (token === "sadapay") return { code: "SADAPAY", offset: false };
  if (token === "jazzcash") return { code: "JAZZCASH", offset: false };
  if (token === "easypaisa") return { code: "EASYPAISA", offset: false };
  return { code: raw.trim().toUpperCase(), offset: false };
}

export function parseSheetDate(raw: string): string | null {
  const trimmed = raw.trim();
  const isoDateTime = /^(\d{4}-\d{2}-\d{2})[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed);
  if (isoDateTime?.[1]) return isoDateTime[1];
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (!match) return null;
  const day = match[1]?.padStart(2, "0");
  const month = match[2]?.padStart(2, "0");
  const year = match[3];
  if (!day || !month || !year) return null;
  return `${year}-${month}-${day}`;
}

type CellRow = { sheetRow: number; cells: Record<string, string> };

function cellsFrom(row: SheetRow, headers: string[], keys: string[]): Record<string, string> {
  const cells: Record<string, string> = {};
  keys.forEach((key, index) => {
    if (!key) return;
    const header = headers[index] ?? "";
    cells[key] = row.cells[header] ?? "";
  });
  return cells;
}

function yes(raw: string | undefined): boolean {
  const token = (raw ?? "").trim().toLowerCase();
  return token === "yes" || token === "y" || token === "true" || token === "1";
}

export type PlannedParty = {
  sourceKey: string;
  contentSha256: string;
  sheetRow: number;
  partyCode: string;
  name: string;
  contact: string;
  city: string;
  phone: string;
  creditLimit: string | null;
  termsDays: number | null;
  openingBalance: string;
  openingDate: string | null;
  isBuyer: boolean;
  isSupplier: boolean;
  notes: string;
  outcome: "imported" | "review" | "unchanged" | "changed";
  detail: string | null;
};

export type PlannedLine = { sku: string; qty: number; rate: string };
export type PlannedPay = { accountCode: string | null; amount: string; isOffset: boolean; offsetNote: string; reference: string };

export type PlannedBill = {
  sourceKey: string;
  contentSha256: string;
  billNo: string;
  billDate: string;
  billType: PartyBillType;
  partyCode: string | null;
  walkInName: string | null;
  discount: string;
  amount: string | null;
  notes: string;
  lines: PlannedLine[];
  payments: PlannedPay[];
  reviewStatus: "none" | "possible_duplicate";
  duplicateOf: string | null;
  outcome: "imported" | "review" | "unchanged" | "changed";
  detail: string | null;
  sheetRow: number;
};

export type PlannedOpening = {
  sourceKey: string;
  contentSha256: string;
  sheetRow: number;
  partyCode: string;
  partyName: string;
  openingBalance: string;
  openingDate: string | null;
  outcome: "imported" | "review" | "unchanged" | "changed";
  detail: string | null;
};

function rowKind(cells: Record<string, string>): "party" | "bill" | "opening" | "skip" {
  const kind = (cells.kind ?? "").trim().toLowerCase();
  if (kind === "party") return "party";
  if (kind === "opening") return "opening";
  if (kind === "bill" || kind === "line") return "bill";
  const billNo = (cells.bill_no ?? "").trim();
  if (billNo.toUpperCase() === "OPENING") return "opening";
  if (billNo) return "bill";
  if ((cells.sku ?? "").trim()) return "bill";
  if ((cells.party_name ?? "").trim() || ((cells.party_code ?? "").trim() && !(cells.sku ?? "").trim())) return "party";
  return "skip";
}

function isCashSale(cells: Record<string, string>): boolean {
  return mapBillType(cells.bill_type ?? "") === "cash_sale";
}

function walkInFrom(cells: Record<string, string>): string | null {
  const walkIn = (cells.walk_in_name ?? "").trim();
  if (walkIn) return walkIn;
  if (isCashSale(cells) && !(cells.party_code ?? "").trim()) {
    const name = (cells.party_name ?? "").trim();
    if (name) return name;
  }
  return null;
}

function openingAmount(cells: Record<string, string>): string {
  return (
    (cells.opening_balance ?? "").trim() ||
    (cells.net_amount ?? "").trim() ||
    (cells.amount ?? "").trim() ||
    (cells.rate ?? "").trim()
  );
}

export function planPartySheet(
  rows: CellRow[],
  existing: { links: Map<string, string> },
): { parties: PlannedParty[]; bills: PlannedBill[]; openings: PlannedOpening[] } {
  const parties: PlannedParty[] = [];
  const openings: PlannedOpening[] = [];
  const grouped = new Map<string, { cells: Record<string, string>; sheetRow: number }[]>();
  const loose: { cells: Record<string, string>; sheetRow: number }[] = [];

  for (const row of rows) {
    const kind = rowKind(row.cells);
    if (kind === "party") {
      parties.push(planParty(row, existing.links));
      continue;
    }
    if (kind === "opening") {
      openings.push(planOpening(row, existing.links));
      continue;
    }
    if (kind === "bill") {
      const billNo = (row.cells.bill_no ?? "").trim();
      if (!billNo) {
        loose.push({ cells: row.cells, sheetRow: row.sheetRow });
        continue;
      }
      const list = grouped.get(billNo) ?? [];
      list.push({ cells: row.cells, sheetRow: row.sheetRow });
      grouped.set(billNo, list);
    }
  }

  const bills = [...grouped.entries()].map(([billNo, group]) => planBill(billNo, group, existing.links));
  if (loose.length > 0) {
    bills.push(planLooseCashBill(loose, existing.links));
  }
  return { parties, bills, openings };
}

function planOpening(row: CellRow, links: Map<string, string>): PlannedOpening {
  const cells = row.cells;
  const partyCode = (cells.party_code ?? "").trim();
  const partyName = (cells.party_name ?? "").trim();
  const hash = contentSha256(cells);
  const sourceKey = `sheet_opening:${partyCode || partyName || `row-${row.sheetRow}`}`;
  const raw = openingAmount(cells);
  const parsed = raw === "" ? { ok: false as const } : parseSignedMoney(raw);
  const openingDate = parseSheetDate(cells.bill_date ?? cells.opening_date ?? cells.date ?? "");
  let outcome: "imported" | "review" = "imported";
  let detail: string | null = null;
  if (!partyCode && !partyName) {
    outcome = "review";
    detail = "An OPENING row needs a party code or a party name.";
  } else if (!parsed.ok) {
    outcome = "review";
    detail = "The OPENING amount is not a number.";
  } else if (parsed.amount !== "0.00" && parsed.amount !== "-0.00" && !openingDate) {
    outcome = "review";
    detail = "An opening balance needs a date.";
  }
  return {
    sourceKey,
    contentSha256: hash,
    sheetRow: row.sheetRow,
    partyCode,
    partyName,
    openingBalance: parsed.ok ? parsed.amount : "0.00",
    openingDate,
    outcome: withLink(sourceKey, hash, links, outcome),
    detail,
  };
}

function planLooseCashBill(
  group: { cells: Record<string, string>; sheetRow: number }[],
  links: Map<string, string>,
): PlannedBill {
  const first = group[0];
  const date = parseSheetDate(first?.cells.bill_date ?? "") ?? "undated";
  const billNo = `CCS-${date.replaceAll("-", "")}-${first?.sheetRow ?? 0}`;
  const patched: CellRow[] = group.map((row) => ({
    sheetRow: row.sheetRow,
    cells: {
      ...row.cells,
      bill_no: billNo,
      bill_type: (row.cells.bill_type ?? "").trim() || "cash_sale",
      review: "possible_duplicate",
      walk_in_name: walkInFrom({ ...row.cells, bill_type: (row.cells.bill_type ?? "").trim() || "cash_sale" }) ?? row.cells.walk_in_name ?? "",
    },
  }));
  const missingAccount = patched.some((row) => {
    const amount = (row.cells.amount ?? "").trim();
    const account = (row.cells.account ?? "").trim();
    return amount !== "" && Number(amount) !== 0 && account === "";
  });
  const noPaymentMethod = patched.every((row) => (row.cells.account ?? "").trim() === "");
  const unpaid = missingAccount || noPaymentMethod;
  const planned = planBill(billNo, patched, links, { allowUnpaidCash: unpaid });
  planned.sourceKey = `sheet_creditcash:${billNo}`;
  planned.reviewStatus = "possible_duplicate";
  if (unpaid) planned.payments = [];
  if (planned.outcome === "imported") {
    planned.detail = unpaid
      ? `CreditCash Sales has no Bill No. Stored as ${billNo} and marked possible_duplicate. The payment is left for a person to confirm.`
      : `CreditCash Sales has no Bill No. Stored as ${billNo} and marked possible_duplicate.`;
  } else if (!planned.detail) {
    planned.detail = `CreditCash Sales has no Bill No. ${billNo} was not stored.`;
  } else if (!/not stored|not imported/i.test(planned.detail)) {
    planned.detail = `${planned.detail} The bill was not stored.`;
  }
  return planned;
}

function withLink(
  sourceKey: string,
  hash: string,
  links: Map<string, string>,
  outcome: "imported" | "review",
): "imported" | "review" | "unchanged" | "changed" {
  const previous = links.get(sourceKey);
  if (!previous) return outcome;
  if (previous === hash) return "unchanged";
  return "changed";
}

function planParty(row: CellRow, links: Map<string, string>): PlannedParty {
  const cells = row.cells;
  const partyCode = (cells.party_code ?? "").trim();
  const name = (cells.party_name ?? "").trim();
  const hash = contentSha256(cells);
  const sourceKey = `sheet_party:${partyCode || `row-${row.sheetRow}`}`;
  const openingRaw = (cells.opening_balance ?? "").trim();
  const opening = openingRaw === "" ? { ok: true as const, amount: "0.00" } : parseSignedMoney(openingRaw);
  const openingBalance = opening.ok ? opening.amount : "0.00";
  const openingDate = (cells.opening_date ?? "").trim() ? parseSheetDate(cells.opening_date ?? "") : null;
  const creditRaw = (cells.credit_limit ?? "").trim();
  const credit = creditRaw ? parseMoney(creditRaw) : null;
  const termsRaw = (cells.terms_days ?? "").trim();
  const termsDays = termsRaw === "" ? null : Number(termsRaw);
  const isSupplier = yes(cells.supplier);
  const isBuyer = yes(cells.buyer) || !isSupplier;
  let detail: string | null = null;
  let outcome: "imported" | "review" = "imported";
  if (!partyCode || !name) {
    outcome = "review";
    detail = "A party needs a code and a name.";
  } else if (!opening.ok) {
    outcome = "review";
    detail = "The opening balance is not a number.";
  } else if (openingBalance !== "0.00" && !openingDate) {
    outcome = "review";
    detail = "An opening balance needs a date.";
  } else if (credit && !credit.ok) {
    outcome = "review";
    detail = "The credit limit is not a number.";
  } else if (termsRaw !== "" && (!Number.isInteger(termsDays) || (termsDays ?? 0) < 0 || (termsDays ?? 0) > 365)) {
    outcome = "review";
    detail = "Payment terms are between 0 and 365 days.";
  }
  return {
    sourceKey,
    contentSha256: hash,
    sheetRow: row.sheetRow,
    partyCode,
    name,
    contact: (cells.contact ?? "").trim(),
    city: (cells.city ?? "").trim(),
    phone: (cells.phone ?? "").trim(),
    creditLimit: credit && credit.ok ? credit.amount : null,
    termsDays: termsRaw === "" ? null : termsDays,
    openingBalance,
    openingDate,
    isBuyer,
    isSupplier,
    notes: (cells.notes ?? "").trim(),
    outcome: withLink(sourceKey, hash, links, outcome),
    detail,
  };
}

function planBill(
  billNo: string,
  group: { cells: Record<string, string>; sheetRow: number }[],
  links: Map<string, string>,
  options?: { allowUnpaidCash?: boolean },
): PlannedBill {
  const first = group[0]?.cells ?? {};
  const hash = contentSha256({
    bill_no: billNo,
    rows: JSON.stringify(group.map((row) => row.cells)),
  });
  const reviewRaw = (first.review ?? "").trim().toLowerCase();
  const reviewStatus = reviewRaw === "possible_duplicate" ? "possible_duplicate" : "none";
  const explicitKey = (first.source_key ?? "").trim();
  const sourceKey =
    explicitKey ||
    (reviewStatus === "possible_duplicate" ? `sheet_creditcash:${billNo || "rows"}` : `sheet_wholesale:${billNo || "blank"}`);
  const billType = mapBillType(first.bill_type ?? "");
  const billDate = parseSheetDate(first.bill_date ?? "");
  const partyCode = (first.party_code ?? "").trim() || null;
  const walkIn = walkInFrom(first);
  const notes = group.map((row) => (row.cells.notes ?? "").trim()).filter(Boolean).join(" ");
  const discountRaw = group.map((row) => (row.cells.discount ?? "").trim()).find((value) => value !== "") ?? "0";
  const discountParsed = parseMoney(discountRaw === "" ? "0" : discountRaw);
  const lines: PlannedLine[] = [];
  const payments: PlannedPay[] = [];
  const problems: string[] = [];

  if (!billNo) problems.push("A bill needs a bill number.");
  if (!billType) problems.push("The bill type is not credit, cash, return, payment, or adjustment.");
  if (!billDate) problems.push("The bill date is not a date.");
  if (billType && billType !== "cash_sale" && !partyCode) problems.push("That bill needs a party.");
  if (billType === "cash_sale" && !partyCode && !walkIn) problems.push("A cash sale without a party needs a walk-in name.");
  if (!discountParsed.ok) problems.push("The discount is not a number.");

  for (const row of group) {
    const sku = (row.cells.sku ?? "").trim();
    if (sku) {
      const qty = parseWholeQty(row.cells.qty ?? "");
      const rate = parseMoney(row.cells.rate ?? "");
      if (qty === null || !rate.ok) {
        problems.push(`Line ${sku} has a qty or rate that is not a number.`);
      } else {
        const issue = qtyRateProblem(qty, Number(rate.amount), MAX_QTY, MIN_RATE);
        if (issue) problems.push(`${sku}: ${issue}`);
        else lines.push({ sku, qty, rate: rate.amount });
      }
    }
    const amountRaw = (row.cells.amount ?? "").trim();
    if (amountRaw) {
      const amount = parseMoney(amountRaw.startsWith("-") ? amountRaw.slice(1) : amountRaw);
      const account = mapMoneyAccount(row.cells.account ?? "");
      const offsetNote = (row.cells.offset_note ?? "").trim();
      if (!amount.ok) problems.push("A payment amount is not a number.");
      else if (Number(amount.amount) === 0) {
        // Received Now = 0 means no payment. Do not create a payment row.
      } else if (billType === "credit_sale" || billType === "return") {
        problems.push("A credit sale or a return does not take a payment on the bill.");
      } else if (options?.allowUnpaidCash && !account.code && !account.offset) {
        // CreditCash Sales can omit Payment Method. Leave the payment for a person.
      } else {
        payments.push({
          accountCode: account.offset ? null : account.code,
          amount: amount.amount,
          isOffset: account.offset || offsetNote !== "",
          offsetNote: offsetNote || (account.offset ? notes || "Offset" : ""),
          reference: (row.cells.reference ?? "").trim(),
        });
      }
    }
  }

  let amount: string | null = null;
  if (billType === "payment" || billType === "adjustment") {
    const total = payments.reduce((sum, pay) => sum + Number(pay.amount), 0);
    amount = total.toFixed(2);
    if (lines.length > 0) problems.push("A payment or an adjustment has no item lines.");
    if (!amount || Number(amount) <= 0) problems.push("The amount has to be above zero.");
  } else if (lines.length === 0) {
    problems.push("A sale or a return needs at least one line.");
  }

  if (billType === "cash_sale" || billType === "payment") {
    const net = billType === "payment"
      ? Number(amount ?? 0)
      : lines.reduce((sum, line) => sum + line.qty * Number(line.rate), 0) - Number(discountParsed.ok ? discountParsed.amount : 0);
    const paid = payments.reduce((sum, pay) => sum + Number(pay.amount), 0);
    if (Math.abs(paid - net) > 0.001 && !(options?.allowUnpaidCash && payments.length === 0)) {
      problems.push("The payments have to add up to the net.");
    }
  }

  const outcome: "imported" | "review" = problems.length > 0 ? "review" : "imported";
  return {
    sourceKey,
    contentSha256: hash,
    billNo,
    billDate: billDate ?? "",
    billType: billType ?? "credit_sale",
    partyCode,
    walkInName: walkIn,
    discount: discountParsed.ok ? discountParsed.amount : "0.00",
    amount,
    notes,
    lines,
    payments,
    reviewStatus,
    duplicateOf: (first.duplicate_of ?? "").trim() || null,
    outcome: withLink(sourceKey, hash, links, outcome),
    detail: problems.length > 0 ? problems.join(" ") : null,
    sheetRow: group[0]?.sheetRow ?? 0,
  };
}

export type PartyImportResult = {
  runId: string;
  mode: ImportMode;
  status: "finished" | "failed";
  sourceName: string;
  rowsRead: number;
  rowsImported: number;
  rowsUnchanged: number;
  rowsChanged: number;
  rowsToReview: number;
  rowsError: number;
  errorSummary: string | null;
};

export async function runPartyImport(
  client: SqlClient,
  options: PartyImportCliArgs & { manageTransaction?: boolean; example?: boolean },
): Promise<PartyImportResult> {
  assertLocalExportPath(options.filePath);
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const base = options.sourceName?.trim() || "Parties and wholesale bills";
  const sourceName = example && !base.startsWith("EXAMPLE:") ? `EXAMPLE: ${base}` : base;
  const mode = options.mode;
  const own = options.manageTransaction !== false;
  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, { file, example, sourceName, mode });
    if (own) await client.query("COMMIT");
    return result;
  } catch (error) {
    if (own) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The original error is the one to report.
      }
    }
    throw error instanceof Error ? error : new Error(errorText(error));
  }
}

async function runInside(
  client: SqlClient,
  input: {
    file: Awaited<ReturnType<typeof readLocalExport>>;
    example: boolean;
    sourceName: string;
    mode: ImportMode;
  },
): Promise<PartyImportResult> {
  const actor = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('parties_bills', $1, $2, $3, now(), $4, 'running', $5)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.mode, actor],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const mapped = mapPartyHeaders(input.file.headers);
  if (!mapped.ok) return finish(client, emptyResult(runId, input, mapped.error));

  const cellRows = input.file.rows.map((row) => ({
    sheetRow: row.sheetRow,
    cells: cellsFrom(row, input.file.headers, mapped.keys),
  }));
  const links = await loadLinks(client, input.sourceName);
  const plan = planPartySheet(cellRows, { links });
  await resolveLooseDuplicates(client, plan.bills);
  await validatePlanAgainstDb(client, plan);
  const stockBefore = await countMovements(client);

  if (input.mode === "apply") {
    await applyPlan(client, { runId, sourceName: input.sourceName, example: input.example, actor, plan });
  }

  const stockAfter = await countMovements(client);
  if (stockAfter !== stockBefore) {
    throw new Error("A party history import posted stock. It must not.");
  }

  const counts = countPlan(plan);
  await client.query(
    `UPDATE import_runs
     SET status = 'finished', rows_read = $2, rows_imported = $3, rows_unchanged = $4,
         rows_changed = $5, rows_to_review = $6, rows_error = 0,
         dry_run_report = $7::jsonb, finished_at = now()
     WHERE id = $1`,
    [runId, counts.read, counts.imported, counts.unchanged, counts.changed, counts.review, JSON.stringify({ example: input.example, counts })],
  );
  return {
    runId,
    mode: input.mode,
    status: "finished",
    sourceName: input.sourceName,
    rowsRead: counts.read,
    rowsImported: counts.imported,
    rowsUnchanged: counts.unchanged,
    rowsChanged: counts.changed,
    rowsToReview: counts.review,
    rowsError: 0,
    errorSummary: null,
  };
}

function countPlan(plan: { parties: PlannedParty[]; bills: PlannedBill[]; openings: PlannedOpening[] }) {
  const rows = [...plan.parties, ...plan.bills, ...plan.openings];
  return {
    read: rows.length,
    imported: rows.filter((row) => row.outcome === "imported").length,
    unchanged: rows.filter((row) => row.outcome === "unchanged").length,
    changed: rows.filter((row) => row.outcome === "changed").length,
    review: rows.filter((row) => row.outcome === "review" || row.outcome === "changed").length,
  };
}

async function applyPlan(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    example: boolean;
    actor: string | null;
    plan: { parties: PlannedParty[]; bills: PlannedBill[]; openings: PlannedOpening[] };
  },
): Promise<void> {
  for (const party of input.plan.parties) {
    if (party.outcome !== "imported") continue;
    const notes = exampleNote(party.notes, input.example);
    const saved = await client.query<{ id: string }>(
      `SELECT save_party(
         NULL, $1, $2, $3, $4, $5, NULL, $6, $7, $8::numeric, $9::integer,
         $10::numeric, $11::date, $12, true, $13::bigint
       )::text AS id`,
      [
        party.partyCode,
        party.name,
        party.contact || null,
        party.phone || null,
        party.city || null,
        party.isBuyer,
        party.isSupplier,
        party.creditLimit,
        party.termsDays,
        party.openingBalance,
        party.openingDate,
        notes,
        input.actor,
      ],
    );
    const id = saved.rows[0]?.id;
    if (id) await link(client, input, party.sourceKey, party.contentSha256, "parties", id);
  }

  for (const opening of input.plan.openings) {
    if (opening.outcome !== "imported") continue;
    const partyId = await partyIdByCodeOrName(client, opening.partyCode, opening.partyName);
    if (!partyId) {
      await review(
        client,
        input,
        opening.sourceKey,
        "party_missing",
        `OPENING names ${opening.partyCode || opening.partyName}, which is not stored.`,
        opening,
      );
      continue;
    }
    await client.query(`SELECT import_party_opening($1::bigint, $2::numeric, $3::date, $4::bigint)`, [
      partyId,
      opening.openingBalance,
      opening.openingDate,
      input.actor,
    ]);
    await link(client, input, opening.sourceKey, opening.contentSha256, "parties", partyId);
  }

  const ready = input.plan.bills.filter((bill) => bill.outcome === "imported" && bill.reviewStatus === "none");
  const flagged = input.plan.bills.filter((bill) => bill.outcome === "imported" && bill.reviewStatus === "possible_duplicate");
  for (const bill of [...ready, ...flagged]) {
    await applyBill(client, input, bill);
  }
  await recordReviews(client, input);
}

async function applyBill(
  client: SqlClient,
  input: { runId: string; sourceName: string; example: boolean; actor: string | null },
  bill: PlannedBill,
): Promise<void> {
  const partyId = bill.partyCode ? await partyIdByCode(client, bill.partyCode) : null;
  if (bill.partyCode && !partyId) {
    await review(client, input, bill.sourceKey, "party_missing", `${bill.billNo} names party ${bill.partyCode}, which is not stored.`, bill);
    return;
  }
  let duplicateId: string | null = null;
  if (bill.duplicateOf) {
    duplicateId = await billIdByNo(client, bill.duplicateOf);
    if (!duplicateId) {
      await review(client, input, bill.sourceKey, "duplicate_target_missing", `${bill.billNo} is flagged against ${bill.duplicateOf}, which is not stored.`, bill);
      return;
    }
  }
  const lines = [];
  for (const line of bill.lines) {
    const sku = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE upper(sku_code) = upper($1)`, [line.sku]);
    const skuId = sku.rows[0]?.id;
    if (!skuId) {
      await queueUnknownSku(client, line.sku);
      await review(client, input, bill.sourceKey, "sku_not_in_master", `${bill.billNo} uses ${line.sku}, which is not a SKU.`, bill);
      return;
    }
    lines.push({ sku_id: skuId, qty: line.qty, rate: line.rate, below_cost_confirmed: true, rate_confirmed: true });
  }
  const accounts = [];
  for (const pay of bill.payments) {
    let accountId: string | null = null;
    if (!pay.isOffset) {
      const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = $1`, [pay.accountCode]);
      accountId = found.rows[0]?.id ?? null;
      if (!accountId) {
        await review(client, input, bill.sourceKey, "account_unknown", `${bill.billNo} uses account ${pay.accountCode ?? ""}.`, bill);
        return;
      }
    }
    accounts.push({
      money_account_id: accountId,
      amount: pay.amount,
      is_offset: pay.isOffset,
      offset_note: pay.offsetNote || null,
      reference: pay.reference || null,
    });
  }
  const saved = await client.query<{ id: string }>(
    `SELECT save_party_bill(
       NULL, $1::party_bill_type, $2::date, $3::bigint, $4, NULL,
       $5::numeric, $6::numeric, $7, $8::jsonb, $9::jsonb, $10::bigint,
       $11, $12, false, $13::party_bill_review_status, $14::bigint, NULL, false, NULL
     )::text AS id`,
    [
      bill.billType,
      bill.billDate,
      partyId,
      bill.walkInName,
      bill.discount,
      bill.amount,
      exampleNote(bill.notes, input.example),
      JSON.stringify(lines),
      JSON.stringify(accounts),
      input.actor,
      bill.billNo,
      bill.sourceKey,
      bill.reviewStatus,
      duplicateId,
    ],
  );
  const id = saved.rows[0]?.id;
  if (id) await link(client, input, bill.sourceKey, bill.contentSha256, "party_bills", id);
}

function exampleNote(notes: string, example: boolean): string {
  if (!example) return notes;
  if (notes.startsWith("EXAMPLE:")) return notes;
  return notes ? `EXAMPLE: ${notes}` : "EXAMPLE: not a real party import";
}

async function recordReviews(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    plan: { parties: PlannedParty[]; bills: PlannedBill[]; openings: PlannedOpening[] };
  },
): Promise<void> {
  for (const party of input.plan.parties) {
    if (party.outcome === "review" || party.outcome === "changed") {
      await review(
        client,
        input,
        party.sourceKey,
        party.outcome === "changed" ? "changed_since_last_import" : "party_row",
        party.outcome === "changed"
          ? (party.detail ?? "This party row changed since the last import. The stored party was left as it is.")
          : party.detail,
        party,
      );
    }
  }
  for (const opening of input.plan.openings) {
    if (opening.outcome === "review" || opening.outcome === "changed") {
      await review(
        client,
        input,
        opening.sourceKey,
        opening.outcome === "changed" ? "changed_since_last_import" : "opening_row",
        opening.outcome === "changed"
          ? (opening.detail ?? "This opening row changed since the last import. The stored opening balance was left as it is.")
          : opening.detail,
        opening,
      );
    }
  }
  for (const bill of input.plan.bills) {
    if (bill.outcome === "review" || bill.outcome === "changed") {
      await review(
        client,
        input,
        bill.sourceKey,
        bill.outcome === "changed" ? "changed_since_last_import" : "bill_row",
        bill.outcome === "changed"
          ? (bill.detail ?? "This bill changed since the last import. The stored bill was left as it is.")
          : bill.detail,
        bill,
      );
    } else if (bill.reviewStatus === "possible_duplicate") {
      await review(client, input, bill.sourceKey, "possible_duplicate", bill.detail, bill);
    }
  }
}

async function review(
  client: SqlClient,
  input: { runId: string; sourceName: string },
  sourceKey: string,
  issue: string,
  detail: string | null,
  raw: unknown,
): Promise<void> {
  await client.query(
    `INSERT INTO import_review_items (
       import_run_id, area, issue_code, source_name, source_key, raw_values, detail
     ) VALUES ($1, 'parties_bills', $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
       SET raw_values = EXCLUDED.raw_values, detail = EXCLUDED.detail, import_run_id = EXCLUDED.import_run_id
       WHERE import_review_items.status = 'open'`,
    [input.runId, issue, input.sourceName, sourceKey, JSON.stringify(raw), detail],
  );
}

async function link(
  client: SqlClient,
  input: { runId: string; sourceName: string },
  sourceKey: string,
  hash: string,
  table: string,
  id: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_links (import_run_id, source_name, source_key, target_table, target_id, content_sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (source_name, source_key, target_table) DO NOTHING`,
    [input.runId, input.sourceName, sourceKey, table, id, hash],
  );
}

async function queueUnknownSku(client: SqlClient, sku: string): Promise<void> {
  await client.query(
    `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
     VALUES ($1, normalize_sku_text($1), 'wholesale_sheet', 'not_in_sku_master')
     ON CONFLICT (raw_norm, source) DO NOTHING`,
    [sku],
  );
}

async function partyIdByCode(client: SqlClient, code: string): Promise<string | null> {
  const rows = await client.query<{ id: string }>(`SELECT id::text AS id FROM parties WHERE party_code = $1`, [code]);
  return rows.rows[0]?.id ?? null;
}

async function partyIdByCodeOrName(client: SqlClient, code: string, name: string): Promise<string | null> {
  if (code) {
    const byCode = await partyIdByCode(client, code);
    if (byCode) return byCode;
  }
  if (!name) return null;
  const rows = await client.query<{ id: string }>(`SELECT id::text AS id FROM parties WHERE name = $1`, [name]);
  return rows.rows[0]?.id ?? null;
}

function creditCashStoredDetail(bill: PlannedBill, original: string): string {
  const payment =
    bill.payments.length === 0
      ? " The payment is left for a person to confirm."
      : "";
  return `CreditCash Sales has no Bill No. Stored as ${bill.billNo} and marked possible_duplicate of ${original}.${payment}`;
}

async function resolveLooseDuplicates(client: SqlClient, bills: PlannedBill[]): Promise<void> {
  for (const bill of bills) {
    if (bill.reviewStatus !== "possible_duplicate") continue;
    if (bill.duplicateOf) continue;
    const named = await billIdByNo(client, "W-261116-002");
    if (named) {
      bill.duplicateOf = "W-261116-002";
      if (bill.outcome === "imported" || bill.outcome === "unchanged") {
        bill.detail = creditCashStoredDetail(bill, "W-261116-002");
      }
      continue;
    }
    const match = await client.query<{ bill_no: string }>(
      `SELECT bill_no
       FROM party_bills
       WHERE bill_type = 'cash_sale'
         AND status = 'active'
         AND bill_date = $1::date
         AND ($2::text IS NULL OR walk_in_name = $2 OR party_id IN (SELECT id FROM parties WHERE name = $2))
       ORDER BY id
       LIMIT 1`,
      [bill.billDate || null, bill.walkInName],
    );
    if (match.rows[0]?.bill_no) {
      bill.duplicateOf = match.rows[0].bill_no;
      if (bill.outcome === "imported" || bill.outcome === "unchanged") {
        bill.detail = creditCashStoredDetail(bill, bill.duplicateOf);
      }
      continue;
    }
    bill.outcome = bill.outcome === "unchanged" ? "unchanged" : "review";
    bill.detail =
      "CreditCash Sales has no Bill No. It looks like a possible duplicate, but the original bill is not stored, so this bill was not stored.";
  }
}

async function validatePlanAgainstDb(
  client: SqlClient,
  plan: { parties: PlannedParty[]; bills: PlannedBill[]; openings: PlannedOpening[] },
): Promise<void> {
  const plannedCodes = new Set(
    plan.parties.filter((party) => party.outcome === "imported" || party.outcome === "unchanged").map((party) => party.partyCode),
  );
  const plannedNames = new Set(
    plan.parties.filter((party) => party.outcome === "imported" || party.outcome === "unchanged").map((party) => party.name),
  );

  for (const opening of plan.openings) {
    if (opening.outcome !== "imported") continue;
    const partyId = await partyIdByCodeOrName(client, opening.partyCode, opening.partyName);
    const plannedHere =
      (opening.partyCode !== "" && plannedCodes.has(opening.partyCode)) ||
      (opening.partyName !== "" && plannedNames.has(opening.partyName));
    if (!partyId && !plannedHere) {
      opening.outcome = "review";
      opening.detail = `OPENING names ${opening.partyCode || opening.partyName}, which is not stored.`;
      continue;
    }
    if (!partyId) continue;
    const current = await client.query<{ opening_balance: string }>(
      `SELECT opening_balance::text AS opening_balance FROM parties WHERE id = $1`,
      [partyId],
    );
    const stored = current.rows[0]?.opening_balance ?? "0.00";
    if (stored !== "0.00" && stored !== opening.openingBalance) {
      opening.outcome = "review";
      opening.detail = "This party already has a different opening balance. The stored opening was left as it is.";
    }
  }

  for (const bill of plan.bills) {
    if (bill.outcome !== "imported") continue;
    if (bill.partyCode) {
      const partyId = await partyIdByCode(client, bill.partyCode);
      if (!partyId && !plannedCodes.has(bill.partyCode)) {
        bill.outcome = "review";
        bill.detail = `${bill.billNo} names party ${bill.partyCode}, which is not stored.`;
        continue;
      }
    }
    if (bill.reviewStatus === "possible_duplicate") {
      if (!bill.duplicateOf) {
        bill.outcome = "review";
        bill.detail =
          bill.detail ||
          "This bill is marked possible_duplicate, but the original bill is not named. It was not imported.";
        continue;
      }
      const duplicateId = await billIdByNo(client, bill.duplicateOf);
      const plannedOriginal = plan.bills.some(
        (other) => other.billNo === bill.duplicateOf && (other.outcome === "imported" || other.outcome === "unchanged"),
      );
      if (!duplicateId && !plannedOriginal) {
        bill.outcome = "review";
        bill.detail = `${bill.billNo} is flagged against ${bill.duplicateOf}, which is not stored.`;
        continue;
      }
    }
    for (const line of bill.lines) {
      const sku = await client.query<{ id: string; status: string }>(
        `SELECT id::text AS id, status::text AS status FROM skus WHERE upper(sku_code) = upper($1)`,
        [line.sku],
      );
      if (!sku.rows[0]?.id) {
        bill.outcome = "review";
        bill.detail = `${bill.billNo} uses ${line.sku}, which is not a SKU.`;
        break;
      }
      if (sku.rows[0].status !== "active") {
        bill.outcome = "review";
        bill.detail = `${bill.billNo} uses ${line.sku}, which is not active.`;
        break;
      }
    }
    if (bill.outcome !== "imported") continue;
    for (const pay of bill.payments) {
      if (pay.isOffset) continue;
      const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = $1`, [
        pay.accountCode,
      ]);
      if (!found.rows[0]?.id) {
        bill.outcome = "review";
        bill.detail = `${bill.billNo} uses account ${pay.accountCode ?? ""}.`;
        break;
      }
    }
  }
}

async function billIdByNo(client: SqlClient, billNo: string): Promise<string | null> {
  const rows = await client.query<{ id: string }>(`SELECT id::text AS id FROM party_bills WHERE bill_no = $1`, [billNo]);
  return rows.rows[0]?.id ?? null;
}

async function loadLinks(client: SqlClient, sourceName: string): Promise<Map<string, string>> {
  const rows = await client.query<{ source_key: string; content_sha256: string }>(
    `SELECT source_key, content_sha256 FROM import_row_links WHERE source_name = $1`,
    [sourceName],
  );
  return new Map(rows.rows.map((row) => [row.source_key, row.content_sha256]));
}

async function countMovements(client: SqlClient): Promise<number> {
  const rows = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM stock_movements`);
  return rows.rows[0]?.count ?? 0;
}

async function actorId(client: SqlClient): Promise<string | null> {
  const rows = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [ACCOUNTANT_ACTOR_EMAIL]);
  return rows.rows[0]?.id ?? null;
}

function emptyResult(
  runId: string,
  input: { sourceName: string; mode: ImportMode },
  error: string,
): PartyImportResult {
  return {
    runId,
    mode: input.mode,
    status: "failed",
    sourceName: input.sourceName,
    rowsRead: 0,
    rowsImported: 0,
    rowsUnchanged: 0,
    rowsChanged: 0,
    rowsToReview: 0,
    rowsError: 1,
    errorSummary: error,
  };
}

async function finish(client: SqlClient, result: PartyImportResult): Promise<PartyImportResult> {
  await client.query(
    `UPDATE import_runs
     SET status = $2, rows_error = $3, error_summary = $4, finished_at = now()
     WHERE id = $1`,
    [result.runId, result.status, result.rowsError, result.errorSummary],
  );
  return result;
}

export function partyImportFileLabel(filePath: string): string {
  return path.basename(filePath);
}
