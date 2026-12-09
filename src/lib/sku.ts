// Keep in lockstep with normalize_sku_text() in db/migrations/004_products_and_skus.sql.
// A database test compares the two on the same inputs.

const SKU_PATTERN = /^(SEL|S[0-9]{2})-([0-9]{2,4})([A-Z])(?:-([0-9]{1,2}))?$/;
const POSIX_SPACE = /[ \t\n\r\f\v]/;
const TRAILING_PUNCT = /[!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-]+$/;

export type ParsedSku = {
  skuCode: string;
  productCode: string;
  designCode: string;
  colourNo: number | null;
  isLegacyCode: boolean;
};

export function normalizeSkuText(raw: string): string {
  const upper = raw.trim().toUpperCase().replace(/^'+/, "");
  const hyphens = upper.replace(new RegExp(`${POSIX_SPACE.source}*-${POSIX_SPACE.source}*`, "g"), "-");
  const spaces = hyphens.replace(new RegExp(`${POSIX_SPACE.source}+`, "g"), " ");
  return spaces.replace(TRAILING_PUNCT, "").trim();
}

// Product = full code including the letter, without the trailing colour number.
// No trailing number = single colour. New codes are SEL-; S##- is legacy.
export function parseSkuCode(raw: string): ParsedSku | null {
  const skuCode = normalizeSkuText(raw);
  const match = SKU_PATTERN.exec(skuCode);
  if (!match) return null;

  const prefix = match[1];
  const digits = match[2];
  const letter = match[3];
  const colour = match[4];
  if (!prefix || !digits || !letter) return null;
  // colour_no is stored as an integer, so "01" would not round-trip into the code.
  if (colour !== undefined && colour !== String(Number(colour))) return null;

  return {
    skuCode,
    productCode: `${prefix}-${digits}${letter}`,
    designCode: `${prefix}-${digits}`,
    colourNo: colour === undefined ? null : Number(colour),
    isLegacyCode: !prefix.startsWith("SEL"),
  };
}
