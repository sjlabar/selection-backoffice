import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HOME_GROUPS, NAV_ITEMS } from "../src/lib/nav";

describe("navigation", () => {
  it("lists every wireframe screen", () => {
    assert.deepEqual(
      NAV_ITEMS.map((item) => item.href),
      [
        "/",
        "/orders",
        "/orders/new",
        "/products",
        "/stock",
        "/dispatch",
        "/dispatch/tracking",
        "/returns",
        "/payments",
        "/expenses",
        "/parties",
        "/production",
        "/reports/pnl",
        "/import",
        "/shopify",
        "/users",
      ],
    );
  });

  it("marks the built screens, including staff sign-in", () => {
    const ready = NAV_ITEMS.filter((item) => item.ready).map((item) => item.href);
    assert.deepEqual(ready, [
      "/",
      "/orders",
      "/orders/new",
      "/products",
      "/stock",
      "/dispatch",
      "/dispatch/tracking",
      "/returns",
      "/payments",
      "/expenses",
      "/parties",
      "/production",
      "/reports/pnl",
      "/import",
      "/shopify",
      "/users",
    ]);
  });

  it("includes the home queue tiles from the wireframe", () => {
    const labels = HOME_GROUPS.flatMap((group) => group.tiles.map((tile) => tile.label));
    assert.deepEqual(labels, [
      "Booked, not picked up",
      "CN pending (prepaid)",
      "Fulfilled on Shopify, CN missing",
      "Cancel pending",
      "Unknown courier statuses",
      "Returned (courier), not received",
      "Not-found scans open",
      "Opening stock review",
      "Negative / zero sellable",
      "Adjustments pending",
      "Unmatched settlement lines",
      "Delivered, not paid",
      "Paid, not delivered",
      "COD mismatch",
      "Bank difference flagged",
      "Remitted, bank not matched",
      "Pending approval",
      "Drafts pending",
      "Production extra, no lot",
      "Possible duplicates",
      "Overdue (15 d)",
      "Import duplicate review",
      "Bill total mismatch",
      "SKU review queue",
      "Shopify sync failed",
      "Lots late at a stage",
      "Typed SKU cost awaiting approval",
      "Wastage HIGH",
      "Monthly profit and loss",
      "Open review items",
      "Cutover reconcile",
      "Last import run",
      "Shopify order sync",
    ]);
  });
});
