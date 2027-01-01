import { createHash } from "node:crypto";
import path from "node:path";
import type { QueryResultRow } from "pg";
import type { ImportMode } from "@/lib/import-report";

export const IMPORT_LOCK_KEY = 861234002;

export type SqlClient = {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};

export function contentSha256(cells: Record<string, string>): string {
  const entries = Object.keys(cells)
    .sort()
    .map((key) => [key, cells[key] ?? ""] as const);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function isExampleImportPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  const dir = path.basename(path.dirname(filePath)).toLowerCase();
  return base.includes(".example.") || base.startsWith("example.") || dir === "examples";
}

export function resolveExampleFlag(filePath: string, sourceName: string | undefined, example: boolean | undefined): boolean {
  if (example === true) return true;
  if (sourceName?.startsWith("EXAMPLE:")) return true;
  return isExampleImportPath(filePath);
}

export function resolveSourceName(requested: string | undefined, example: boolean): string {
  const base = requested?.trim() || "Selection Stock / Sheet1";
  if (example && !base.startsWith("EXAMPLE:")) return `EXAMPLE: ${base}`;
  return base;
}

export type SkuImportCliArgs = {
  filePath: string;
  mode: ImportMode;
  sourceName?: string;
  snapshotTakenAt?: Date;
  sheetName?: string;
  reportMissing?: boolean;
};

export function parseSkuImportArgs(argv: string[]): { ok: true; args: SkuImportCliArgs } | { ok: false; error: string } {
  let filePath = "";
  let mode: ImportMode = "dry_run";
  let sourceName: string | undefined;
  let snapshot: string | undefined;
  let sheetName: string | undefined;
  let reportMissing = false;
  let apply = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--") continue;
    if (token === "--help" || token === "-h") {
      return { ok: false, error: "" };
    }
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
    if (token === "--snapshot" || token.startsWith("--snapshot=")) {
      const value = next();
      if (!value) return { ok: false, error: "--snapshot needs a date or time." };
      snapshot = value;
      continue;
    }
    if (token === "--sheet" || token.startsWith("--sheet=")) {
      const value = next();
      if (!value) return { ok: false, error: "--sheet needs a tab name." };
      sheetName = value;
      continue;
    }
    if (token === "--report-missing") {
      reportMissing = true;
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

  let snapshotTakenAt: Date | undefined;
  if (snapshot) {
    const parsed = parseSnapshot(snapshot);
    if (!parsed) return { ok: false, error: "--snapshot needs a date (YYYY-MM-DD) or an ISO time." };
    snapshotTakenAt = parsed;
  }

  return { ok: true, args: { filePath, mode, sourceName, snapshotTakenAt, sheetName, reportMissing } };
}

function parseSnapshot(value: string): Date | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00+05:00`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "Import failed.";
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}
