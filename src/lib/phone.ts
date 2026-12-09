// Keep in lockstep with normalize_pk_phone() in db/migrations/005_customers_and_orders.sql.
// A database test compares the two on the same inputs.

// Digits only, then 03XXXXXXXXX. 923XXXXXXXXX and 3XXXXXXXXX are rewritten.
// Anything else, including landlines, is null.
export function normalizePkPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (/^03[0-9]{9}$/.test(digits)) return digits;
  if (/^923[0-9]{9}$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^3[0-9]{9}$/.test(digits)) return `0${digits}`;
  return null;
}
