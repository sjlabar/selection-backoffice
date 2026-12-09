import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSkuText, parseSkuCode } from "../src/lib/sku";

describe("normalizeSkuText", () => {
  it("trims, uppercases, and drops a leading apostrophe", () => {
    assert.equal(normalizeSkuText("  'sel-9001a  "), "SEL-9001A");
  });

  it("removes spaces around hyphens and trailing punctuation", () => {
    assert.equal(normalizeSkuText("sel - 9001a."), "SEL-9001A");
  });

  it("collapses inner spaces instead of deleting them", () => {
    assert.equal(normalizeSkuText("sel  9001   a"), "SEL 9001 A");
  });

  it("keeps a space that is not a SKU hyphen", () => {
    assert.equal(normalizeSkuText("EXAMPLE: SKU missing"), "EXAMPLE: SKU MISSING");
  });
});

describe("parseSkuCode", () => {
  it("treats a code with no trailing number as a single-colour product", () => {
    assert.deepEqual(parseSkuCode("SEL-9001A"), {
      skuCode: "SEL-9001A",
      productCode: "SEL-9001A",
      designCode: "SEL-9001",
      colourNo: null,
      isLegacyCode: false,
    });
  });

  it("treats the trailing number as the colour and the letter as part of the product", () => {
    const parsed = parseSkuCode("s10-67b-2");
    assert.equal(parsed?.productCode, "S10-67B");
    assert.equal(parsed?.colourNo, 2);
    assert.equal(parsed?.isLegacyCode, true);
    assert.notEqual(parseSkuCode("S10-67A")?.productCode, parseSkuCode("S10-67B")?.productCode);
  });

  it("accepts a two-digit colour", () => {
    assert.equal(parseSkuCode("SEL-1009A-14")?.colourNo, 14);
  });

  it("rejects a colour that would not round-trip through an integer", () => {
    assert.equal(parseSkuCode("SEL-1009A-01"), null);
  });

  it("rejects blank text, SKU missing, and codes that are not the pattern", () => {
    assert.equal(parseSkuCode("   "), null);
    assert.equal(parseSkuCode("SKU missing"), null);
    assert.equal(parseSkuCode("SEL-1B"), null);
    assert.equal(parseSkuCode("SEL9001A"), null);
  });
});
