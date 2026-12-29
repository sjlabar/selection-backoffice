// Keep in lockstep with normalize_pk_phone() in
// db/migrations/025_orders_import_blockers.sql (replaces the 005 function).
// A database test compares the two on the same inputs.

// Digits only, then 03XXXXXXXXX.
// 3XXXXXXXXX, 923XXXXXXXXX, 00923XXXXXXXXX, and 9203XXXXXXXXX are rewritten.
// Anything else, including landlines and foreign numbers, is null.
export function normalizePkPhone(raw: string): string | null {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("92")) digits = digits.slice(2);
  if (/^03[0-9]{9}$/.test(digits)) return digits;
  if (/^3[0-9]{9}$/.test(digits)) return `0${digits}`;
  return null;
}
