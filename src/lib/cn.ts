// Matches normalize_cn in db/migrations/006_dispatch_and_couriers.sql.
// Trim, drop a leading apostrophe, drop spaces, upper-case. Empty becomes null.
export function normalizeCn(raw: string | null | undefined): string | null {
  const stripped = (raw ?? "")
    .trim()
    .replace(/^['‘’]+/u, "")
    .replace(/\s+/gu, "");
  if (stripped.length === 0) return null;
  return stripped.toUpperCase();
}
