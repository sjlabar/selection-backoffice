import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

const MAX_BYTES = 20_000_000;

export class ImportFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportFileError";
  }
}

export type SheetRow = {
  sheetRow: number;
  cells: Record<string, string>;
};

export type TabularFile = {
  path: string;
  sha256: string;
  headers: string[];
  rows: SheetRow[];
};

export type ReadExportOptions = {
  sheet?: string;
};

// A local export on disk. URLs are rejected so a run cannot reach a live sheet,
// Shopify, or a courier portal.
export function assertLocalExportPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed === "") {
    throw new ImportFileError("Pass a local .csv, .xlsx, or .xls file.");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.includes("://")) {
    throw new ImportFileError(
      "Import reads a local file only. It does not connect to Google Sheets, Shopify, or a courier portal.",
    );
  }
  return path.resolve(trimmed);
}

export async function readLocalExport(filePath: string, options?: ReadExportOptions): Promise<TabularFile> {
  const resolved = assertLocalExportPath(filePath);
  const info = await stat(resolved).catch(() => null);
  if (!info || !info.isFile()) {
    throw new ImportFileError(`Import file not found: ${resolved}`);
  }
  if (info.size > MAX_BYTES) {
    throw new ImportFileError("The import file is larger than 20 MB.");
  }
  const bytes = await readFile(resolved);
  const parsed = parseTabularBytes(resolved, bytes, options);
  return { path: resolved, ...parsed };
}

export function parseTabularBytes(
  filePath: string,
  bytes: Buffer,
  options?: ReadExportOptions,
): { sha256: string; headers: string[]; rows: SheetRow[] } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const ext = path.extname(filePath).toLowerCase();
  const sheet = options?.sheet?.trim() || undefined;
  let matrix: MatrixRow[] | null = null;
  if (ext === ".csv") {
    if (sheet) throw new ImportFileError("--sheet is only for an .xlsx workbook.");
    matrix = parseCsvBytes(bytes);
  } else if (ext === ".xlsx") {
    matrix = parseXlsxBytes(bytes, sheet);
  } else if (ext === ".xls" || looksLikeHtml(bytes)) {
    if (sheet) throw new ImportFileError("--sheet is only for an .xlsx workbook.");
    matrix = parseHtmlOrXlsBytes(bytes);
  }
  if (!matrix) {
    throw new ImportFileError("Import reads a .csv, .xlsx, or Leopards HTML .xls file.");
  }
  return { sha256, ...matrixToTable(matrix) };
}

type MatrixRow = { sheetRow: number; values: string[] };

const HEADER_HINTS = new Set([
  "sku",
  "sku code",
  "code",
  "quantity",
  "qty",
  "cost price",
  "cost",
  "unit cost",
  "cost/pc",
  "counted",
  "counted qty",
  "count",
  "location",
  "location code",
  "loc",
  "date",
  "order date",
  "order #",
  "order no",
  "order number",
  "source",
  "channel",
  "customer name",
  "phone",
  "city",
  "product",
  "sale amount",
  "advance received",
  "cod amount",
  "cod",
  "payment mode",
  "payment received",
  "courier",
  "cn",
  "cn#",
  "cn #",
  "cn/tracking #",
  "cn/tracking",
  "tracking #",
  "tracking",
  "tracking number",
  "order stage",
  "status",
  "date/time",
  "batch id",
  "batch",
  "raw scan",
  "consignment number",
  "consginment number",
  "order ref no",
  "order ref",
  "customer reference",
  "shipping charges",
  "shipping chg",
  "income tax",
  "sales tax",
  "wth tax",
  "section",
  "wht it 2%",
  "wht st 2%",
  "net charges",
  "bill no",
  "bill number",
  "bill date",
  "bill type",
  "party id",
  "party code",
  "party name",
  "party/customer",
  "party / customer",
  "customer",
  "customer name",
  "walk-in name",
  "walk in name",
  "received now",
  "payment method",
  "category",
  "amount",
  "amount (pkr)",
  "cod amount (pkr)",
  "vendor",
  "description",
  "paid from",
  "expense no",
  "entry id",
  "kind",
  "rate",
  "discount",
  "net amount",
  "opening balance",
]);

function headerHintKey(value: string): string {
  return value.trim().toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ");
}

function leopardsHeaderKey(value: string): string {
  return headerHintKey(value)
    .replace(/[.#]+/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeHeader(values: string[]): boolean {
  const keys = values.map(headerHintKey).filter((key) => key !== "");
  if (keys.length < 2) return false;
  const hits = keys.filter((key) => HEADER_HINTS.has(key)).length;
  return hits >= 2;
}

function matrixToTable(matrix: MatrixRow[]): { headers: string[]; rows: SheetRow[] } {
  const filled = matrix.filter((row) => row.values.some((value) => value.trim() !== ""));
  if (filled.length === 0) {
    throw new ImportFileError("The file has no header row.");
  }
  const headerIndex = filled.findIndex((row) => looksLikeHeader(row.values));
  const headerRow = filled[headerIndex >= 0 ? headerIndex : 0];
  if (!headerRow) {
    throw new ImportFileError("The file has no header row.");
  }
  const headers = headerRow.values.map((value) => value.trim());
  const start = (headerIndex >= 0 ? headerIndex : 0) + 1;
  const rows: SheetRow[] = [];
  for (const row of filled.slice(start)) {
    const cells: Record<string, string> = {};
    headers.forEach((header, index) => {
      if (header === "") return;
      cells[header] = (row.values[index] ?? "").trim();
    });
    rows.push({ sheetRow: row.sheetRow, cells });
  }
  return { headers: headers.filter((header) => header !== ""), rows };
}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const table: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      table.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch ?? "";
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    table.push(row);
  }
  return table;
}

function parseCsvBytes(bytes: Buffer): MatrixRow[] {
  return parseCsv(bytes.toString("utf8")).map((values, index) => ({
    sheetRow: index + 1,
    values,
  }));
}

function looksLikeHtml(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 256).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<table") || head.includes("<table");
}

function parseHtmlOrXlsBytes(bytes: Buffer): MatrixRow[] {
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf) {
    throw new ImportFileError("This .xls file is a binary workbook. Save it as .xlsx or CSV.");
  }
  if (!looksLikeHtml(bytes) && !bytes.toString("utf8").toLowerCase().includes("<table")) {
    throw new ImportFileError("The .xls file is not HTML that this import can read.");
  }
  const html = bytes.toString("utf8");
  const tables = parseHtmlTables(html);
  if (tables.length === 0) {
    throw new ImportFileError("The HTML file has no table.");
  }
  const leopards = leopardsHtmlToMatrix(html, tables);
  if (leopards) return leopards;
  return htmlTablesToMatrix(tables)[0] ?? [];
}

type HtmlTable = { caption: string; rows: string[][] };

function parseHtmlTables(html: string): HtmlTable[] {
  const tables: HtmlTable[] = [];
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch: RegExpExecArray | null;
  while ((tableMatch = tableRe.exec(html))) {
    const before = html.slice(0, tableMatch.index);
    const caption = htmlText(before.slice(Math.max(0, before.length - 400)));
    const body = tableMatch[1] ?? "";
    const rows: string[][] = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(body))) {
      const cells: string[] = [];
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowMatch[1] ?? ""))) {
        cells.push(htmlText(cellMatch[1] ?? ""));
      }
      if (cells.length > 0) rows.push(cells);
    }
    tables.push({ caption, rows });
  }
  return tables;
}

function htmlTablesToMatrix(tables: HtmlTable[]): MatrixRow[][] {
  return tables.map((table) =>
    table.rows.map((values, rowIndex) => ({
      sheetRow: rowIndex + 1,
      values,
    })),
  );
}

function htmlText(raw: string): string {
  return decodeXml(
    raw
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

const LEOPARDS_HEADERS = [
  "Section",
  "CN",
  "Order Ref",
  "Status",
  "COD Amount",
  "WHT IT 2%",
  "WHT ST 2%",
  "Net Charges",
  "Fuel",
  "GST",
  "Total",
  "Reason",
];

function leopardsHtmlToMatrix(html: string, tables: HtmlTable[]): MatrixRow[] | null {
  const classified = tables
    .map((table) => ({ table, section: classifyLeopardsTable(table) }))
    .filter((entry) => entry.section !== null);
  const looksLikeCheque =
    classified.length >= 2 ||
    /leopard|cheque detail|cod collected|billed charges/i.test(html);
  if (classified.length === 0 || !looksLikeCheque) return null;
  const matrix: MatrixRow[] = [{ sheetRow: 1, values: LEOPARDS_HEADERS }];
  let sheetRow = 2;
  for (const entry of classified) {
    const rows = htmlTablesToMatrix([entry.table])[0] ?? [];
    const headerIndex = rows.findIndex((row) => looksLikeLeopardsHeader(row.values));
    if (headerIndex < 0) continue;
    const headers = rows[headerIndex]?.values ?? [];
    for (const row of rows.slice(headerIndex + 1)) {
      if (!row.values.some((value) => value.trim() !== "")) continue;
      if (isGrandTotalRow(row.values)) continue;
      const mapped = mapLeopardsHtmlRow(entry.section ?? "cod", headers, row.values);
      if (!mapped) continue;
      matrix.push({ sheetRow, values: mapped });
      sheetRow += 1;
    }
  }
  return matrix.length > 1 ? matrix : null;
}

function looksLikeLeopardsHeader(values: string[]): boolean {
  const keys = values.map(leopardsHeaderKey);
  const hasCn = keys.some(
    (key) =>
      key === "cn" ||
      key.includes("consignment") ||
      key.includes("tracking") ||
      key === "cn no" ||
      key === "cn number",
  );
  return hasCn && keys.filter((key) => key !== "").length >= 2;
}

function classifyLeopardsTable(table: HtmlTable): "cod" | "billed" | "adjustment" | null {
  const header = table.rows.find((values) => looksLikeLeopardsHeader(values) || values.some((value) => value.trim() !== ""));
  const keys = (header ?? []).map(leopardsHeaderKey).join(" ");
  const blob = `${table.caption} ${keys} ${table.rows
    .slice(0, 3)
    .map((row) => row.join(" "))
    .join(" ")}`.toLowerCase();
  if (/\badjust/.test(blob) || /\breason\b/.test(blob)) return "adjustment";
  if (/\bbilled/.test(blob) || /\bnet charges\b/.test(blob) || /\bshipping/.test(blob) || /\bfuel\b/.test(blob)) {
    return "billed";
  }
  if (/\bcod\b/.test(blob) || /\bwht\b/.test(blob) || /\bgross collected\b/.test(blob)) return "cod";
  if (looksLikeLeopardsHeader(header ?? [])) return "cod";
  return null;
}

function isGrandTotalRow(values: string[]): boolean {
  return values.some((value) => /^grand\s*total$/i.test(value.trim()));
}

function mapLeopardsHtmlRow(section: string, headers: string[], values: string[]): string[] | null {
  const cells = new Map<string, string>();
  headers.forEach((header, index) => {
    cells.set(leopardsHeaderKey(header), (values[index] ?? "").trim());
  });
  const pick = (...names: string[]) => {
    for (const name of names) {
      const value = cells.get(name);
      if (value) return value;
    }
    return "";
  };
  const cn = pick("cn", "cn no", "cn number", "consignment number", "consignment no", "tracking number", "tracking no");
  if (!cn || /^grand\s*total$/i.test(cn)) return null;
  return [
    section,
    cn,
    pick("order ref", "order ref no", "order reference", "customer reference", "order id", "ref no"),
    pick("status", "cn status", "delivery status"),
    pick("cod amount", "cod", "cod collected", "gross collected", "gross collected amount"),
    pick("wht it 2%", "wht it", "wht it 2", "income tax"),
    pick("wht st 2%", "wht st", "wht st 2", "sales tax"),
    pick("net charges", "shipping charges", "shipping chg", "delivery charges", "charges"),
    pick("fuel", "fuel surcharge"),
    pick("gst"),
    pick("total", "net amount", "amount"),
    pick("reason", "remarks", "narration"),
  ];
}

function stripElementNamespaces(xml: string): string {
  return xml.replace(/<\/?([A-Za-z_][\w.-]*):/g, (match) => match.replace(/[A-Za-z_][\w.-]*:/, ""));
}

function parseXlsxBytes(bytes: Buffer, sheetName?: string): MatrixRow[] {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    if (looksLikeHtml(bytes)) return parseHtmlOrXlsBytes(bytes);
    throw new ImportFileError("The file is not an xlsx workbook.");
  }
  const files = readZip(bytes);
  const workbookName = findZipName(files, /^xl\/workbook\.xml$/i);
  if (!workbookName) {
    throw new ImportFileError("The xlsx workbook has no workbook.xml.");
  }
  const workbook = stripElementNamespaces(files.get(workbookName)?.toString("utf8") ?? "");
  const relsName = findZipName(files, /^xl\/_rels\/workbook\.xml\.rels$/i);
  const rels = relsName ? stripElementNamespaces(files.get(relsName)?.toString("utf8") ?? "") : "";
  const sheets = listWorkbookSheets(workbook, rels);
  if (sheets.length === 0) {
    throw new ImportFileError("The xlsx workbook has no worksheet.");
  }
  const chosen = sheetName
    ? sheets.find((entry) => entry.name.toLowerCase() === sheetName.toLowerCase())
    : sheets[0];
  if (!chosen) {
    throw new ImportFileError(
      `The workbook has no sheet named ${sheetName}. Sheets: ${sheets.map((entry) => entry.name).join(", ")}.`,
    );
  }
  const sheetPath = joinZipPath(workbookName, chosen.target);
  const sheet = files.get(sheetPath) ?? files.get(findZipName(files, new RegExp(`^${escapeRegExp(sheetPath)}$`, "i")) ?? "");
  if (!sheet) {
    throw new ImportFileError("The xlsx worksheet could not be read.");
  }
  const sharedName = sharedStringsName(rels, workbookName, files);
  const shared = sharedName ? readSharedStrings(stripElementNamespaces(files.get(sharedName)?.toString("utf8") ?? "")) : [];
  const stylesName = workbookStylesName(rels, workbookName, files);
  const styles = readXlsxStyles(
    stylesName ? stripElementNamespaces(files.get(stylesName)?.toString("utf8") ?? "") : "",
    /\bdate1904="(?:1|true)"/i.test(workbook),
  );
  return readSheetRows(stripElementNamespaces(sheet.toString("utf8")), shared, styles);
}

function listWorkbookSheets(workbookXml: string, relsXml: string): { name: string; target: string }[] {
  const sheets: { name: string; target: string }[] = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  for (const match of workbookXml.matchAll(sheetRe)) {
    const attrs = match[1] ?? "";
    const relId = attr(attrs, "r:id") ?? attr(attrs, "id");
    const name = attr(attrs, "name") ?? "";
    if (!relId) continue;
    const rel = new RegExp(`<Relationship\\b[^>]*Id="${escapeRegExp(relId)}"[^>]*Target="([^"]+)"`).exec(relsXml)
      ?? new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${escapeRegExp(relId)}"`).exec(relsXml);
    const target = rel?.[1];
    if (!target) continue;
    sheets.push({ name, target });
  }
  return sheets;
}

function sharedStringsName(relsXml: string, workbookName: string, files: Map<string, Buffer>): string | null {
  const rel = /Target="([^"]*sharedStrings[^"]*)"/.exec(relsXml);
  if (rel?.[1]) {
    const joined = joinZipPath(workbookName, rel[1]);
    return findZipName(files, new RegExp(`^${escapeRegExp(joined)}$`, "i"));
  }
  return findZipName(files, /^xl\/sharedStrings\.xml$/i);
}

function readSharedStrings(xml: string): string[] {
  const values: string[] = [];
  const blocks = xml.split(/<si\b[^>]*>/);
  for (const block of blocks.slice(1)) {
    const body = block.split(/<\/si>/)[0] ?? "";
    values.push(xmlText(body));
  }
  return values;
}

type XlsxStyles = {
  date1904: boolean;
  dateKind: Array<"none" | "date" | "datetime" | "time">;
};

function workbookStylesName(relsXml: string, workbookName: string, files: Map<string, Buffer>): string | null {
  const rel = /Target="([^"]*styles[^"]*)"/.exec(relsXml);
  if (rel?.[1]) {
    const joined = joinZipPath(workbookName, rel[1]);
    return findZipName(files, new RegExp(`^${escapeRegExp(joined)}$`, "i"));
  }
  return findZipName(files, /^xl\/styles\.xml$/i);
}

function readXlsxStyles(xml: string, date1904: boolean): XlsxStyles {
  const custom = new Map<number, string>();
  for (const match of xml.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(attr(match[1] ?? "", "numFmtId"));
    const code = decodeXml(attr(match[1] ?? "", "formatCode") ?? "");
    if (Number.isInteger(id)) custom.set(id, code);
  }
  const dateKind: Array<"none" | "date" | "datetime" | "time"> = [];
  const xfsBlock = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
  for (const match of xfsBlock.matchAll(/<xf\b([^>]*)\/?>/g)) {
    const numFmtId = Number(attr(match[1] ?? "", "numFmtId") ?? "0");
    dateKind.push(classifyNumberFormat(numFmtId, custom.get(numFmtId) ?? null));
  }
  return { date1904, dateKind };
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILTIN_DATETIME_FORMATS = new Set([22]);
const BUILTIN_TIME_FORMATS = new Set([18, 19, 20, 21, 45, 46, 47]);

function classifyNumberFormat(id: number, code: string | null): "none" | "date" | "datetime" | "time" {
  if (BUILTIN_DATE_FORMATS.has(id)) return "date";
  if (BUILTIN_DATETIME_FORMATS.has(id)) return "datetime";
  if (BUILTIN_TIME_FORMATS.has(id)) return "time";
  if (!code) return "none";
  const stripped = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/_./g, "")
    .replace(/\*./g, "");
  const hasYear = /y/i.test(stripped);
  const hasDay = /d/i.test(stripped);
  const hasHour = /h/i.test(stripped);
  const hasSecond = /s/i.test(stripped);
  const hasMonth = /m/i.test(stripped);
  if (hasYear || hasDay || (hasMonth && !hasHour && !hasSecond)) {
    return hasHour || hasSecond ? "datetime" : "date";
  }
  if (hasHour || hasSecond) return "time";
  return "none";
}

function readSheetRows(xml: string, shared: string[], styles: XlsxStyles): MatrixRow[] {
  const rows: MatrixRow[] = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rowIndex = 0;
  for (const match of xml.matchAll(rowRe)) {
    rowIndex += 1;
    const rowAttrs = match[1] ?? "";
    const rowBody = match[2] ?? "";
    const stated = attr(rowAttrs, "r");
    const sheetRow = stated && /^\d+$/.test(stated) ? Number(stated) : rowIndex;
    const values: string[] = [];
    let nextCol = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    for (const cell of rowBody.matchAll(cellRe)) {
      const attrs = cell[1] ?? "";
      const inner = cell[2] ?? "";
      const ref = attr(attrs, "r");
      const col = ref ? columnIndex(ref) : nextCol;
      if (col === null) continue;
      while (values.length < col) values.push("");
      values[col] = cellText(attrs, inner, shared, styles);
      nextCol = col + 1;
    }
    rows.push({ sheetRow, values });
  }
  return rows;
}

function cellText(attrs: string, inner: string, shared: string[], styles: XlsxStyles): string {
  const kind = attr(attrs, "t");
  if (kind === "inlineStr") return xmlText(inner);
  const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
  const text = decodeXml(raw).trim();
  if (kind === "s") {
    const index = Number(text);
    return Number.isInteger(index) ? (shared[index] ?? "") : "";
  }
  if (kind === "str") return text;
  if (kind === "b") return text === "1" || text.toLowerCase() === "true" ? "TRUE" : text === "0" || text.toLowerCase() === "false" ? "FALSE" : text;
  if (kind === "d") return formatIsoDateCell(text);
  if (kind === "e") return text;
  if (kind && kind !== "n") return text;
  if (text === "") return "";
  const styleIndex = Number(attr(attrs, "s") ?? "");
  const dateKind = Number.isInteger(styleIndex) ? (styles.dateKind[styleIndex] ?? "none") : "none";
  if (dateKind !== "none") {
    const formatted = excelSerialToIso(text, styles.date1904, dateKind !== "date");
    if (formatted) return formatted;
  }
  return formatNumericCell(text);
}

function formatIsoDateCell(text: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?/.exec(text);
  if (!match?.[1]) return text;
  if (!match[2] || match[2] === "00:00:00" || match[2] === "00:00") return match[1];
  const time = match[2].length === 5 ? `${match[2]}:00` : match[2];
  return `${match[1]}T${time}`;
}

function formatNumericCell(raw: string): string {
  const expanded = expandNumericText(raw);
  return expanded ?? raw;
}

function expandNumericText(raw: string): string | null {
  const text = raw.trim();
  const sci = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (sci) {
    const sign = sci[1] === "-" ? "-" : "";
    const whole = sci[2] ?? "0";
    const frac = sci[3] ?? "";
    const exp = Number(sci[4]);
    if (!Number.isInteger(exp)) return null;
    const digits = `${whole}${frac}`.replace(/^0+(?=\d)/, "") || "0";
    const point = whole.length + exp;
    let out: string;
    if (point <= 0) out = `0.${"0".repeat(-point)}${digits}`;
    else if (point >= digits.length) out = `${digits}${"0".repeat(point - digits.length)}`;
    else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
    return formatPlainNumber(`${sign}${out}`);
  }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return null;
  return formatPlainNumber(text);
}

function formatPlainNumber(text: string): string {
  const negative = text.startsWith("-");
  const unsigned = text.replace(/^[+-]/, "");
  const [wholeRaw, frac = ""] = unsigned.split(".");
  const whole = (wholeRaw ?? "0").replace(/^0+(?=\d)/, "") || "0";
  if (frac === "" || /^0+$/.test(frac)) return `${negative ? "-" : ""}${whole}`;
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function excelSerialToIso(raw: string, date1904: boolean, withTime: boolean): string | null {
  const expanded = expandNumericText(raw) ?? raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(expanded)) return null;
  const serial = Number(expanded);
  if (!Number.isFinite(serial)) return null;
  const whole = Math.floor(serial);
  const frac = serial - whole;
  let utcMs: number;
  if (date1904) {
    utcMs = Date.UTC(1904, 0, 1) + whole * 86_400_000;
  } else {
    const adjusted = whole >= 60 ? whole : whole + 1;
    utcMs = Date.UTC(1899, 11, 30) + adjusted * 86_400_000;
  }
  const date = new Date(utcMs);
  if (Number.isNaN(date.getTime())) return null;
  const isoDate = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  if (!withTime && frac === 0) return isoDate;
  const totalSeconds = Math.round(frac * 86_400);
  const dayCarry = Math.floor(totalSeconds / 86_400);
  const seconds = ((totalSeconds % 86_400) + 86_400) % 86_400;
  const stamped = dayCarry === 0 ? date : new Date(utcMs + dayCarry * 86_400_000);
  const ymd = `${stamped.getUTCFullYear()}-${String(stamped.getUTCMonth() + 1).padStart(2, "0")}-${String(stamped.getUTCDate()).padStart(2, "0")}`;
  if (!withTime && seconds === 0) return ymd;
  const hour = Math.floor(seconds / 3600);
  const minute = Math.floor((seconds % 3600) / 60);
  const second = seconds % 60;
  if (!withTime && hour === 0 && minute === 0 && second === 0) return ymd;
  return `${ymd}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

function xmlText(xml: string): string {
  const parts: string[] = [];
  for (const match of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
    parts.push(decodeXml(match[1] ?? ""));
  }
  return parts.join("");
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, "&");
}

function attr(attrs: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return match?.[1] ?? null;
}

function columnIndex(cellRef: string): number | null {
  const letters = /^[A-Z]+/i.exec(cellRef)?.[0]?.toUpperCase();
  if (!letters) return null;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function readZip(bytes: Buffer): Map<string, Buffer> {
  let eocd = -1;
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ImportFileError("The xlsx file is not a zip archive.");
  const count = bytes.readUInt16LE(eocd + 10);
  let cursor = bytes.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n += 1) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ImportFileError("The xlsx file is not a zip archive.");
    }
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ImportFileError("The xlsx file is not a zip archive.");
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataOffset, dataOffset + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new ImportFileError("The xlsx file uses a compression method this import cannot read.");
    if (data.length > MAX_BYTES) throw new ImportFileError("The xlsx sheet is larger than 20 MB.");
    files.set(name.replaceAll("\\", "/"), data);
  }
  return files;
}

function findZipName(files: Map<string, Buffer>, pattern: RegExp): string | null {
  for (const name of files.keys()) {
    if (pattern.test(name)) return name;
  }
  return null;
}

function joinZipPath(baseFile: string, target: string): string {
  if (target.startsWith("/")) return target.replace(/^\/+/, "");
  const dir = baseFile.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") dir.pop();
    else if (part !== "." && part !== "") dir.push(part);
  }
  return dir.join("/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
