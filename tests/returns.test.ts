import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agingBucket,
  isReturnKind,
  isReturnReason,
  notFoundReasonLabel,
  parsePieceQty,
  returnKindLabel,
  returnReasonLabel,
} from "../src/lib/returns-format";

describe("returns formatting", () => {
  it("labels kinds, reasons, and the aging buckets", () => {
    assert.equal(returnKindLabel("courier_rto"), "Courier return");
    assert.equal(returnKindLabel("customer_return"), "Customer return");
    assert.equal(returnKindLabel("exchange"), "Exchange");
    assert.equal(returnReasonLabel("damaged_in_transit"), "Damaged in transit");
    assert.equal(returnReasonLabel("unknown"), "Unknown");
    assert.equal(notFoundReasonLabel("no_shipment_for_cn"), "No shipment for this CN");
    assert.equal(agingBucket(0), "0-3 days");
    assert.equal(agingBucket(3), "0-3 days");
    assert.equal(agingBucket(4), "4-7 days");
    assert.equal(agingBucket(8), "8-14 days");
    assert.equal(agingBucket(15), "15+ days");
    assert.equal(agingBucket(Number.NaN), "0-3 days");
  });

  it("accepts whole piece counts and the return enums", () => {
    assert.equal(parsePieceQty("0"), 0);
    assert.equal(parsePieceQty(" 2 "), 2);
    assert.equal(parsePieceQty(""), null);
    assert.equal(parsePieceQty("-1"), null);
    assert.equal(parsePieceQty("1.5"), null);
    assert.equal(isReturnKind("courier_rto"), true);
    assert.equal(isReturnKind("void"), false);
    assert.equal(isReturnReason("refused"), true);
    assert.equal(isReturnReason("late"), false);
  });
});