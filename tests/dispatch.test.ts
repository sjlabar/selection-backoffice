import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeCn } from "../src/lib/cn";
import { formatWaiting, parsePickupTime, shipmentStatusLabel } from "../src/lib/dispatch-format";

describe("consignment numbers", () => {
  it("trims, drops a leading apostrophe and spaces, and upper-cases", () => {
    assert.equal(normalizeCn("  mx75 90000001 "), "MX7590000001");
    assert.equal(normalizeCn("'564152690000002"), "564152690000002");
    assert.equal(normalizeCn("‘MX7590000001’"), "MX7590000001’");
    assert.equal(normalizeCn("   "), null);
    assert.equal(normalizeCn(""), null);
    assert.equal(normalizeCn(null), null);
  });
});

describe("dispatch display", () => {
  it("formats how long a parcel has been waiting", () => {
    assert.equal(formatWaiting(0), "0m");
    assert.equal(formatWaiting(3600), "1h");
    assert.equal(formatWaiting(86400), "1d");
    assert.equal(formatWaiting("7200"), "2h");
    assert.equal(formatWaiting(-1), "—");
  });

  it("reads a pickup time as a Karachi timestamp and rejects a bad date", () => {
    assert.equal(parsePickupTime(""), null);
    assert.equal(parsePickupTime("2026-11-08T18:00"), "2026-11-08 18:00:00");
    assert.equal(parsePickupTime("2026-02-31T10:00"), null);
    assert.equal(parsePickupTime("nope"), null);
  });

  it("labels shipment statuses", () => {
    assert.equal(shipmentStatusLabel("picked_up"), "Picked up");
    assert.equal(shipmentStatusLabel("returned"), "Returned");
  });
});