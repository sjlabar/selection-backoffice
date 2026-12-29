import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatPktDate, formatPkr } from "../src/lib/format";
import {
  ORDER_CHANNELS,
  ORDER_STATUSES,
  containsPattern,
  hasOrderListFilters,
  isOrderId,
  orderDatesReversed,
  parseOrderListFilters,
  searchPhoneDigits,
} from "../src/lib/order-format";
import { normalizePkPhone } from "../src/lib/phone";

describe("order list filters", () => {
  it("keeps the six statuses and does not treat Booked, Pending, or Remitted as statuses", () => {
    assert.deepEqual(ORDER_STATUSES, [
      "placed",
      "confirmed",
      "dispatched",
      "delivered",
      "returned",
      "cancelled",
    ]);
    assert.equal(ORDER_STATUSES.includes("booked" as never), false);
    assert.equal(ORDER_CHANNELS.includes("wholesale" as never), false);
  });

  it("reads status, channel, and dates, and drops values that are not in the schema", () => {
    const filters = parseOrderListFilters({
      q: "  #9001 ",
      status: "dispatched",
      channel: "whatsapp",
      from: "2026-11-01",
      to: "2026-11-30",
    });
    assert.deepEqual(filters, {
      q: "#9001",
      status: "dispatched",
      channel: "whatsapp",
      from: "2026-11-01",
      to: "2026-11-30",
    });
    assert.equal(hasOrderListFilters(filters), true);

    const ignored = parseOrderListFilters({
      status: "booked",
      channel: "wholesale",
      from: "2026-02-31",
      to: "nope",
      q: "   ",
    });
    assert.deepEqual(ignored, {
      q: null,
      status: null,
      channel: null,
      from: null,
      to: null,
    });
    assert.equal(hasOrderListFilters(ignored), false);
  });

  it("uses the first query value and notices a reversed date range", () => {
    const filters = parseOrderListFilters({
      status: ["confirmed", "placed"],
      from: "2026-12-01",
      to: "2026-11-01",
    });
    assert.equal(filters.status, "confirmed");
    assert.equal(orderDatesReversed(filters), true);
  });

  it("searches an order number, and a phone only when there are at least four digits", () => {
    assert.equal(searchPhoneDigits("#9001"), "9001");
    assert.equal(searchPhoneDigits("0300-9001001"), "03009001001");
    assert.equal(searchPhoneDigits("M-9"), null);
    assert.equal(containsPattern("100%_\\"), "%100\\%\\_\\\\%");
  });

  it("accepts an order id that fits in bigint", () => {
    assert.equal(isOrderId("1"), true);
    assert.equal(isOrderId("9001"), true);
    assert.equal(isOrderId("0"), false);
    assert.equal(isOrderId("01"), false);
    assert.equal(isOrderId("9223372036854775807"), true);
    assert.equal(isOrderId("9223372036854775808"), false);
  });
});

describe("normalizePkPhone", () => {
  it("rewrites 03, 92, and 3 prefixes and rejects other numbers", () => {
    assert.equal(normalizePkPhone("0300-900-1001"), "03009001001");
    assert.equal(normalizePkPhone("+92 300 9001001"), "03009001001");
    assert.equal(normalizePkPhone("3009001001"), "03009001001");
    assert.equal(normalizePkPhone("+9203009001001"), "03009001001");
    assert.equal(normalizePkPhone("00923009001001"), "03009001001");
    assert.equal(normalizePkPhone("+923009001001"), "03009001001");
    assert.equal(normalizePkPhone("+15550001111"), null);
    assert.equal(normalizePkPhone("0212345678"), null);
    assert.equal(normalizePkPhone(""), null);
  });
});

describe("order display", () => {
  it("formats a calendar date and a PKR amount", () => {
    assert.equal(formatPktDate("2026-11-02"), "02 Nov 2026");
    assert.equal(formatPkr("4500.00"), "Rs 4,500.00");
    assert.equal(formatPkr("0"), "Rs 0.00");
  });
});