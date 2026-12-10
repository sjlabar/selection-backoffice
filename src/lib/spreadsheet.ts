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

// A local export on disk. URLs are rejected so a run cannot reach a live sheet,
// Shopify, or a courier portal.
export function assertLocalExportPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed === "") {
    throw new ImportFileError("Pass a local .csv or .xlsx file.");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.includes("://")) {
    throw new ImportFileError(
      "Import reads a local file only. It does not connect to Google Sheets, Shopify, or a courier portal.",
    );
  }
  return path.resolve(trimmed);
}

export async function readLocalExport(filePath: string): Promise<TabularFile> {
  const resolved = assertLocalExportPath(filePath);
  const info = await stat(resolved).catch(() => null);
  if (!info || !info.isFile()) {
    throw new ImportFileError(`Import file not found: ${resolved}`);
  }
  if (info.size > MAX_BYTES) {
    throw new ImportFileError("The import file is larger than 20 MB.");
  }
  const bytes = await readFile(resolved);
  const parsed = parseTabularBytes(resolved, bytes);
  return { path: resolved, ...parsed };
}

export function parseTabularBytes(
  filePath: string,
  bytes: Buffer,
): { sha256: string; headers: string[]; rows: SheetRow[] } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const ext = path.extname(filePath).toLowerCase();
  const matrix = ext === ".csv" ? parseCsvBytes(bytes) : ext === ".xlsx" ? parseXlsxBytes(bytes) : null;
  if (!matrix) {
    throw new ImportFileError("Import reads a .csv or .xlsx file.");
  }
  return { sha256, ...matrixToTable(matrix) };
}

type MatrixRow = { sheetRow: number; values: string[] };

function matrixToTable(matrix: MatrixRow[]): { headers: string[]; rows: SheetRow[] } {
  const filled = matrix.filter((row) => row.values.some((value) => value.trim() !== ""));
  const headerRow = filled[0];
  if (!headerRow) {
    throw new ImportFileError("The file has no header row.");
  }
  const headers = headerRow.values.map((value) => value.trim());
  const rows: SheetRow[] = [];
  for (const row of filled.slice(1)) {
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

function parseXlsxBytes(bytes: Buffer): MatrixRow[] {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ImportFileError("The file is not an xlsx workbook.");
  }
  const files = readZip(bytes);
  const workbookName = findZipName(files, /^xl\/workbook\.xml$/i);
  if (!workbookName) {
    throw new ImportFileError("The xlsx workbook has no workbook.xml.");
  }
  const workbook = files.get(workbookName)?.toString("utf8") ?? "";
  const relsName = findZipName(files, /^xl\/_rels\/workbook\.xml\.rels$/i);
  const rels = relsName ? (files.get(relsName)?.toString("utf8") ?? "") : "";
  const sheetTarget = firstSheetTarget(workbook, rels);
  if (!sheetTarget) {
    throw new ImportFileError("The xlsx workbook has no worksheet.");
  }
  const sheetName = joinZipPath(workbookName, sheetTarget);
  const sheet = files.get(sheetName) ?? files.get(findZipName(files, new RegExp(`^${escapeRegExp(sheetName)}$`, "i")) ?? "");
  if (!sheet) {
    throw new ImportFileError("The xlsx worksheet could not be read.");
  }
  const sharedName = sharedStringsName(rels, workbookName, files);
  const shared = sharedName ? readSharedStrings(files.get(sharedName)?.toString("utf8") ?? "") : [];
  return readSheetRows(sheet.toString("utf8"), shared);
}

function firstSheetTarget(workbookXml: string, relsXml: string): string | null {
  const sheet = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbookXml);
  const relId = sheet?.[1];
  if (!relId) return null;
  const rel = new RegExp(`<Relationship\\b[^>]*Id="${escapeRegExp(relId)}"[^>]*Target="([^"]+)"`).exec(relsXml);
  return rel?.[1] ?? null;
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

function readSheetRows(xml: string, shared: string[]): MatrixRow[] {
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
      values[col] = cellText(attrs, inner, shared);
      nextCol = col + 1;
    }
    rows.push({ sheetRow, values });
  }
  return rows;
}

function cellText(attrs: string, inner: string, shared: string[]): string {
  const kind = attr(attrs, "t");
  if (kind === "inlineStr") return xmlText(inner);
  const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
  const text = decodeXml(raw).trim();
  if (kind === "s") {
    const index = Number(text);
    return Number.isInteger(index) ? (shared[index] ?? "") : "";
  }
  return text;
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
