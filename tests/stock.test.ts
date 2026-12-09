import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatQty,
  movementLabel,
  parseStockListFilters,
  parseStockQty,
  shopifySyncLabel,
  stockSearchTerm,
} from "../src/lib/stock-format";

describe("stock screen helpers", () => {
  it("labels the movement types from the stock spec", () => {
    assert.equal(movementLabel("sale_dispatch"), "Sale dispatch");
    assert.equal(movementLabel("return_receipt"), "Return");
    assert.equal(movementLabel("production_lot_receipt"), "Production");
    assert.equal(movementLabel("adjustment"), "Adjustment");
    assert.equal(formatQty(3), "+3");
    assert.equal(formatQty(-2), "-2");
  });

  it("reads the stock list filters and rejects a blank quantity", () => {
    assert.deepEqual(
      parseStockListFilters({ q: "  sel-9001 ", location: "WH", low: "1", negative: "0" }),
      { q: "sel-9001", location: "WH", low: true, negative: false },
    );
    assert.equal(parseStockListFilters({ location: "warehouse" }).location, "");
    assert.equal(parseStockQty("+4"), 4);
    assert.equal(parseStockQty("-1"), -1);
    assert.equal(parseStockQty("0"), null);
    assert.equal(parseStockQty("1.5"), null);
    assert.equal(stockSearchTerm("100%"), "100\\%");
  });

  it("shows Shopify as off unless the global switch is on", () => {
    assert.equal(shopifySyncLabel({ globalEnabled: false, status: "pending" }), "off");
    assert.equal(shopifySyncLabel({ globalEnabled: true, status: "pending" }), "queued");
    assert.equal(shopifySyncLabel({ globalEnabled: true, status: null }), "not queued");
  });
});
