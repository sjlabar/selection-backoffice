import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  bookOrdersViaApi,
  cancelApiBooking,
  generateApiLoadsheet,
  moneyText,
  setBookingApiEnabled,
} from "../src/lib/courier-booking";
import { leopardsAdapter } from "../src/lib/couriers/leopards";
import { mnpAdapter } from "../src/lib/couriers/mnp";
import { postexAdapter } from "../src/lib/couriers/postex";
import { tcsAdapter } from "../src/lib/couriers/tcs";
import { traxAdapter } from "../src/lib/couriers/trax";
import { bookingAdapter, cancelSupported, loadsheetSupported } from "../src/lib/couriers/index";
import type { BookShipmentInput, CourierSecrets, TrackContext } from "../src/lib/couriers/types";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null };

function headerMap(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key.toLowerCase()] = value;
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
  return out;
}

function createFetch(respond: (call: Call, index: number) => { status: number; body: string }) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const host = new URL(url).host;
    if (host !== "courier.test") throw new Error(`Refusing a courier call to ${host}`);
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: headerMap(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    const result = respond(call, calls.length);
    return new Response(result.body, { status: result.status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, calls };
}

function testEnv(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...values };
}

function ctx(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv): TrackContext {
  return {
    fetch: fetchImpl,
    sleep: async () => {},
    timeoutMs: 1000,
    maxAttempts: 2,
    backoffMs: 1,
    gapMs: 0,
    env,
    callLabel: "booking",
  };
}

function secrets(values: Record<string, string>): CourierSecrets {
  return { ref: "FIXTURE", values, secretValues: Object.values(values) };
}

const parcel: BookShipmentInput = {
  orderRef: "#920001",
  pieces: 2,
  weightGrams: 500,
  codAmount: "1500.00",
  consigneeName: "Example Buyer",
  consigneePhone: "03009201001",
  consigneeAddress: "House 12, Example Street",
  consigneeCity: "Lahore",
  consigneeEmail: null,
  remarks: null,
  paymentMode: "cod",
  accountNo: "203628",
};

const leoEnv = {
  LEOPARDS_CITIES_URL: "https://courier.test/leopards/getAllCities",
  LEOPARDS_BOOK_URL: "https://courier.test/leopards/bookPacket",
  LEOPARDS_CANCEL_URL: "https://courier.test/leopards/cancel",
  LEOPARDS_LOADSHEET_URL: "https://courier.test/leopards/loadsheet",
};

describe("courier booking adapters", () => {
  const realFetch = globalThis.fetch;
  before(() => {
    globalThis.fetch = async () => {
      throw new Error("A booking test called fetch directly.");
    };
  });
  after(() => {
    globalThis.fetch = realFetch;
  });

  it("normalises a COD amount and rejects a third decimal", () => {
    assert.equal(moneyText("1500"), "1500.00");
    assert.equal(moneyText("1500.5"), "1500.50");
    assert.equal(moneyText("1500.50"), "1500.50");
    assert.equal(moneyText("1500.505"), null);
    assert.equal(moneyText("-1"), null);
  });

  it("books a Leopards packet after a city lookup and keeps the password out of the summary", async () => {
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          status: 1,
          error: 0,
          track_number: "MX7592000001",
          slip_link: "https://courier.test/leopards/slip/MX7592000001",
        }),
      };
    });
    const result = await leopardsAdapter.bookShipment(
      parcel,
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.cn, "MX7592000001");
    assert.equal(result.labelUrl, "https://courier.test/leopards/slip/MX7592000001");
    assert.equal(calls.length, 2);
    assert.match(calls[1]?.body ?? "", /destination_city=42/);
    assert.match(calls[1]?.body ?? "", /booked_packet_collect_amount=1500\.00/);
    assert.match(calls[1]?.body ?? "", /booked_packet_weight=500/);
    assert.match(calls[1]?.body ?? "", /origin_city=self/);
    assert.match(calls[1]?.body ?? "", /fixture-leo-password/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-leo-password/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-leo-key/);
  });

  it("does not book when Leopards has no matching city", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({ status: 1, city_list: [{ id: "9", name: "Karachi" }] }),
    }));
    const result = await leopardsAdapter.bookShipment(
      parcel,
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /no city named Lahore/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url.includes("bookPacket"), false);
  });

  it("cancels a Leopards CN and reads a loadsheet challan", async () => {
    const cancel = createFetch(() => ({ status: 200, body: JSON.stringify({ status: 1, error: 0 }) }));
    const cancelled = await leopardsAdapter.cancelBooking(
      "MX7592000001",
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(cancel.fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(cancelled.ok, true);
    assert.match(cancel.calls[0]?.body ?? "", /cn_numbers=MX7592000001/);

    const sheet = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        status: 1,
        error: 0,
        load_sheet_id: "8074777",
        slip_link: "https://courier.test/leopards/load/8074777",
      }),
    }));
    const generated = await leopardsAdapter.generateLoadsheet(
      ["MX7592000001"],
      secrets({ API_KEY: "k", API_PASSWORD: "p" }),
      ctx(sheet.fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(generated.ok, true);
    if (!generated.ok) return;
    assert.equal(generated.challanNo, "8074777");
    assert.equal(generated.slipUrl, "https://courier.test/leopards/load/8074777");
  });

  it("drops an http Leopards slip and redacts a password in the error", async () => {
    const { fetchImpl } = createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      return {
        status: 200,
        body: JSON.stringify({ status: 0, error: "bad key fixture-leo-password" }),
      };
    });
    const failed = await leopardsAdapter.bookShipment(
      parcel,
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(failed.ok, false);
    if (failed.ok) return;
    assert.match(failed.error, /\[redacted\]/);
    assert.doesNotMatch(failed.error, /fixture-leo-password/);
    if (failed.log) assert.doesNotMatch(failed.log.responseSummary, /fixture-leo-password/);

    const slip = createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      return {
        status: 200,
        body: JSON.stringify({ status: 1, error: 0, track_number: "MX7592000002", slip_link: "http://courier.test/slip" }),
      };
    });
    const booked = await leopardsAdapter.bookShipment(
      parcel,
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(slip.fetchImpl, testEnv(leoEnv)),
    );
    assert.equal(booked.ok, true);
    if (!booked.ok) return;
    assert.equal(booked.labelUrl, null);
  });

  it("books PostEx with the token header and does not put the token in the summary", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: { trackingNumber: "27600000000901", invoiceUrl: "https://courier.test/postex/label/901" },
      }),
    }));
    const result = await postexAdapter.bookShipment(
      { ...parcel, paymentMode: "bank_prepaid", codAmount: "0.00" },
      secrets({ TOKEN: "fixture-postex-token" }),
      ctx(fetchImpl, testEnv({ POSTEX_BOOK_URL: "https://courier.test/postex/create-order", POSTEX_LABEL_URL: "https://courier.test/postex/invoice" })),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.cn, "27600000000901");
    assert.equal(result.labelUrl, "https://courier.test/postex/label/901");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.headers.token, "fixture-postex-token");
    assert.match(calls[0]?.body ?? "", /"invoicePayment":0/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-postex-token/);
  });

  it("cancels PostEx with PUT and reports a rejected status", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({ statusCode: "400", statusMessage: "already picked" }),
    }));
    const result = await postexAdapter.cancelBooking(
      "27600000000901",
      secrets({ TOKEN: "fixture-postex-token" }),
      ctx(fetchImpl, testEnv({ POSTEX_CANCEL_URL: "https://courier.test/postex/cancel-order" })),
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /already picked/);
    assert.equal(calls[0]?.method, "PUT");
  });

  it("does not call Trax when the account ids are unset", async () => {
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("trax should not be called");
    };
    const result = await traxAdapter.bookShipment(parcel, secrets({ API_KEY: "fixture-trax-key" }), ctx(fetchImpl, testEnv()));
    assert.equal(called, false);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /TRAX_PICKUP_ADDRESS_ID/);
    assert.equal(result.log, null);
    assert.equal(loadsheetSupported("trax", testEnv()), false);
    assert.equal(loadsheetSupported("trax", testEnv({ TRAX_LOADSHEET_URL: "https://courier.test/trax/load" })), true);
    assert.equal(bookingAdapter("sonic"), traxAdapter);
    assert.equal(bookingAdapter("trax"), traxAdapter);
    assert.equal(loadsheetSupported("sonic", testEnv()), false);
  });

  it("books Trax when the ids are set and treats status 0 as success", async () => {
    const env = {
      TRAX_CITIES_URL: "https://courier.test/trax/cities",
      TRAX_BOOK_URL: "https://courier.test/trax/book",
      TRAX_PICKUP_ADDRESS_ID: "15",
      TRAX_PRODUCT_TYPE_ID: "24",
      TRAX_SERVICE_TYPE_ID: "1",
      TRAX_SHIPPING_MODE_ID: "1",
      TRAX_CHARGES_MODE_ID: "4",
      TRAX_PAYMENT_MODE_COD: "1",
      TRAX_PAYMENT_MODE_PREPAID: "2",
    };
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("/cities")) {
        return { status: 200, body: JSON.stringify({ status: 0, cities: [{ id: 56, name: "Lahore" }] }) };
      }
      return { status: 200, body: JSON.stringify({ status: 0, message: "booked", tracking_number: "150000920001" }) };
    });
    const result = await traxAdapter.bookShipment(
      parcel,
      secrets({ API_KEY: "fixture-trax-key" }),
      ctx(fetchImpl, testEnv(env)),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.cn, "150000920001");
    assert.equal(calls[1]?.headers.authorization, "fixture-trax-key");
    assert.match(calls[1]?.body ?? "", /"consignee_city_id":56/);
    assert.match(calls[1]?.body ?? "", /"amount":1500/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-trax-key/);
    const unsupported = await traxAdapter.generateLoadsheet(["150000920001"], secrets({ API_KEY: "fixture-trax-key" }), ctx(fetchImpl, testEnv(env)));
    assert.equal(unsupported.ok, false);
    if (unsupported.ok) return;
    assert.equal(unsupported.unsupported, true);
  });

  it("books TCS after auth and does not log the client secret", async () => {
    const env = {
      TCS_AUTH_URL: "https://courier.test/tcs/auth",
      TCS_BOOK_URL: "https://courier.test/tcs/booking/create",
      TCS_ACCOUNT: "04011K1",
      TCS_COST_CENTER_CODE: "CC001",
      TCS_SHIPPER_NAME: "Selection",
      TCS_SHIPPER_ADDRESS: "Warehouse",
      TCS_SHIPPER_CITY: "Lahore",
      TCS_SHIPPER_MOBILE: "03009201000",
    };
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("/auth")) {
        return { status: 200, body: JSON.stringify({ result: { accessToken: "fixture-tcs-bearer" } }) };
      }
      return { status: 200, body: JSON.stringify({ message: "SUCCESS", consignmentNo: "100000920001" }) };
    });
    const result = await tcsAdapter.bookShipment(
      parcel,
      secrets({ CLIENT_ID: "fixture-tcs-id", CLIENT_SECRET: "fixture-tcs-secret" }),
      ctx(fetchImpl, testEnv(env)),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.cn, "100000920001");
    assert.match(calls[0]?.url ?? "", /clientsecret=fixture-tcs-secret/);
    assert.equal(calls[1]?.headers.authorization, "Bearer fixture-tcs-bearer");
    assert.match(calls[1]?.body ?? "", /"codamount":1500/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-tcs-secret/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-tcs-bearer/);
    assert.equal(cancelSupported("tcs", testEnv()), false);
    const cancelled = await tcsAdapter.cancelBooking("100000920001", secrets({ CLIENT_ID: "a", CLIENT_SECRET: "b" }), ctx(fetchImpl, testEnv(env)));
    assert.equal(cancelled.ok, false);
    if (cancelled.ok) return;
    assert.equal(cancelled.unsupported, true);
    assert.equal(calls.length, 2);
  });

  it("books M&P and strips the password from the summary", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify([
        { isSuccess: "true", message: "Order saved successfully!", orderReferenceId: "564152692000001" },
      ]),
    }));
    const result = await mnpAdapter.bookShipment(
      { ...parcel, accountNo: "18A675" },
      secrets({ USERNAME: "fixture-mnp-user", PASSWORD: "fixture-mnp-password" }),
      ctx(
        fetchImpl,
        testEnv({
          MNP_BOOK_URL: "https://courier.test/mnp/InsertBookingData",
          MNP_LOCATION_ID: "41",
          MNP_SUB_ACCOUNT_ID: "3376",
        }),
      ),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.cn, "564152692000001");
    assert.equal(result.courierBookingRef, "564152692000001");
    assert.match(calls[0]?.body ?? "", /fixture-mnp-password/);
    assert.match(calls[0]?.body ?? "", /"weight":0.5/);
    assert.match(calls[0]?.body ?? "", /"AccountNo":"18A675"/);
    assert.match(calls[0]?.body ?? "", /"locationID":"41"/);
    assert.match(calls[0]?.body ?? "", /"subAccountId":3376/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-mnp-password/);
    assert.doesNotMatch(result.log.requestSummary, /fixture-mnp-user/);
    const sheet = await mnpAdapter.generateLoadsheet(
      ["564152692000001"],
      secrets({ USERNAME: "fixture-mnp-user", PASSWORD: "fixture-mnp-password" }),
      ctx(fetchImpl, testEnv()),
    );
    assert.equal(sheet.ok, false);
    if (sheet.ok) return;
    assert.match(sheet.error, /MNP_LOCATION_ID/);
    assert.equal(sheet.log, null);
  });
});

describe("courier API booking rules", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-courier-booking-test" });
  const realFetch = globalThis.fetch;

  before(async () => {
    globalThis.fetch = async () => {
      throw new Error("A booking test called fetch directly.");
    };
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
    globalThis.fetch = realFetch;
  });

  async function actor(): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function openAccount(code: string, accountNo: string, ref: string, booking = true): Promise<string> {
    const result = await client.query<{ id: string }>(
      `
      INSERT INTO courier_accounts (
        courier_id, account_no, account_type, api_enabled, booking_api_enabled, api_credential_ref, notes
      )
      SELECT id, $2, 'cod', false, $4, $3, 'EXAMPLE: booking test'
      FROM couriers WHERE code = $1
      RETURNING id::text AS id
      `,
      [code, accountNo, ref, booking],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function confirmedOrder(
    orderNo: string,
    phone: string,
    amounts: { sale?: string; advance?: string; mode?: "cod" | "bank_prepaid"; shipPhone?: string } = {},
  ): Promise<string> {
    const customer = await client.query<{ id: string }>(
      `
      INSERT INTO customers (phone_norm, name, city, address)
      VALUES ($1, 'Example Buyer', 'Lahore', 'House 12, Example Street')
      RETURNING id::text AS id
      `,
      [phone],
    );
    const order = await client.query<{ id: string; cod: string }>(
      `
      INSERT INTO orders (
        order_no, channel, customer_id, ship_name, ship_phone, ship_city, ship_address,
        order_date, status, payment_mode, sale_amount, advance_received, notes
      ) VALUES (
        $1, 'manual', $2::bigint, 'Example Buyer', $3, 'Lahore', 'House 12, Example Street',
        DATE '2026-12-12', 'confirmed', $4::payment_mode, $5::numeric, $6::numeric, 'EXAMPLE: booking test'
      )
      RETURNING id::text AS id, cod_amount::text AS cod
      `,
      [
        orderNo,
        customer.rows[0]?.id,
        amounts.shipPhone ?? phone,
        amounts.mode ?? "cod",
        amounts.sale ?? "2000.00",
        amounts.advance ?? "500.00",
      ],
    );
    const id = order.rows[0]?.id;
    assert.ok(id);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, NULL, 'confirmed', 'user')`,
      [id],
    );
    return id;
  }

  function envFor(ref: string): NodeJS.ProcessEnv {
    return testEnv({
      ...leoEnv,
      [`${ref}_API_KEY`]: "fixture-leo-key",
      [`${ref}_API_PASSWORD`]: "fixture-leo-password",
    });
  }

  function citiesAndBook(cn: string, slip = "https://courier.test/leopards/slip") {
    return createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      if (call.url.includes("loadsheet")) {
        return {
          status: 200,
          body: JSON.stringify({ status: 1, error: 0, load_sheet_id: "8074999", slip_link: "https://courier.test/leopards/load" }),
        };
      }
      if (call.url.includes("cancel")) {
        return { status: 200, body: JSON.stringify({ status: 1, error: 0 }) };
      }
      return {
        status: 200,
        body: JSON.stringify({ status: 1, error: 0, track_number: cn, slip_link: slip, booked_packet_id: `ref-${cn}` }),
      };
    });
  }

  async function orderStatus(orderId: string): Promise<{ status: string; cod: string; dispatched: number }> {
    const result = await client.query<{ status: string; cod: string; dispatched: number }>(
      `
      SELECT
        o.status::text AS status,
        o.cod_amount::text AS cod,
        (
          SELECT count(*)::int FROM order_status_history AS h
          WHERE h.order_id = o.id AND h.to_status = 'dispatched'
        ) AS dispatched
      FROM orders AS o
      WHERE o.id = $1::bigint
      `,
      [orderId],
    );
    const row = result.rows[0];
    assert.ok(row);
    return row;
  }

  it("does not call the courier when booking is off", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-OFF", "LEO_OFF", false);
    const orderId = await confirmedOrder("#920101", "03009201001");
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("should not book");
    };
    const outcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [orderId],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: await actor(),
        expectedCod: { [orderId]: "1500.00" },
      },
      { fetch: fetchImpl, env: envFor("LEO_OFF") },
    );
    assert.equal(called, false);
    assert.match(outcome.failed[0]?.error ?? "", /Booking API is off/);
    assert.equal((await orderStatus(orderId)).status, "confirmed");
    const shipments = await client.query(`SELECT 1 FROM shipment_orders WHERE order_id = $1::bigint`, [orderId]);
    assert.equal(shipments.rowCount, 0);
  });

  it("stores an API CN, the order COD, and a log without the password, and does not dispatch", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-101", "LEO_101");
    const orderId = await confirmedOrder("#920102", "03009201002");
    const { fetchImpl, calls } = citiesAndBook("MX7592000102");
    const outcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [orderId],
        accountId,
        mode: "one",
        pieces: 2,
        weightGrams: 500,
        actorId: await actor(),
        expectedCod: { [orderId]: "1500.00" },
      },
      { fetch: fetchImpl, env: envFor("LEO_101"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(outcome.failed.length, 0);
    assert.equal(outcome.booked[0]?.cn, "MX7592000102");
    assert.match(calls[1]?.body ?? "", /booked_packet_collect_amount=1500\.00/);
    const shipment = await client.query<{
      source: string;
      cod: string;
      ref: string;
      label: string;
      status: string;
    }>(
      `
      SELECT booking_source::text AS source, cod_amount::text AS cod, courier_booking_ref AS ref,
             label_url AS label, status::text AS status
      FROM shipments WHERE id = $1::bigint
      `,
      [outcome.booked[0]?.shipmentId],
    );
    assert.equal(shipment.rows[0]?.source, "api");
    assert.equal(shipment.rows[0]?.cod, "1500.00");
    assert.equal(shipment.rows[0]?.ref, "ref-MX7592000102");
    assert.equal(shipment.rows[0]?.label, "https://courier.test/leopards/slip");
    assert.equal(shipment.rows[0]?.status, "booked");
    const order = await orderStatus(orderId);
    assert.equal(order.status, "confirmed");
    assert.equal(order.dispatched, 0);
    const log = await client.query<{ request_summary: string; ok: boolean }>(
      `SELECT request_summary, ok FROM courier_api_calls WHERE shipment_id = $1::bigint`,
      [outcome.booked[0]?.shipmentId],
    );
    assert.equal(log.rows[0]?.ok, true);
    assert.match(log.rows[0]?.request_summary ?? "", /courier\.test/);
    assert.doesNotMatch(log.rows[0]?.request_summary ?? "", /fixture-leo-password/);
    const tracking = await client.query<{ api_enabled: boolean }>(
      `SELECT api_enabled FROM courier_accounts WHERE id = $1::bigint`,
      [accountId],
    );
    assert.equal(tracking.rows[0]?.api_enabled, false);
  });

  it("leaves the order unbooked when the courier rejects it", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-102", "LEO_102");
    const orderId = await confirmedOrder("#920103", "03009201003");
    const { fetchImpl } = createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      return { status: 200, body: JSON.stringify({ status: 0, error: "city closed fixture-leo-password" }) };
    });
    const outcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [orderId],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: await actor(),
        expectedCod: { [orderId]: "1500.00" },
      },
      { fetch: fetchImpl, env: envFor("LEO_102"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.match(outcome.failed[0]?.error ?? "", /\[redacted\]/);
    assert.doesNotMatch(outcome.failed[0]?.error ?? "", /fixture-leo-password/);
    assert.equal((await orderStatus(orderId)).status, "confirmed");
    const shipments = await client.query(`SELECT 1 FROM shipment_orders WHERE order_id = $1::bigint`, [orderId]);
    assert.equal(shipments.rowCount, 0);
    const log = await client.query<{ ok: boolean; response_summary: string }>(
      `SELECT ok, response_summary FROM courier_api_calls WHERE courier_account_id = $1::bigint`,
      [accountId],
    );
    assert.equal(log.rows[0]?.ok, false);
    assert.doesNotMatch(log.rows[0]?.response_summary ?? "", /fixture-leo-password/);
  });

  it("rejects a duplicate CN and a second active shipment without booking the duplicate", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-103", "LEO_103");
    const first = await confirmedOrder("#920104", "03009201004");
    const second = await confirmedOrder("#920105", "03009201005");
    const user = await actor();
    const courier = await client.query<{ id: string }>(
      `SELECT courier_id::text AS id FROM courier_accounts WHERE id = $1::bigint`,
      [accountId],
    );
    await client.query(
      `SELECT book_shipment(ARRAY[$1::bigint], 'courier', $2::bigint, $3::bigint, 'MX7592000104', false, NULL, $4::bigint)`,
      [first, courier.rows[0]?.id, accountId, user],
    );
    const duplicateFetch = citiesAndBook("MX7592000104");
    const duplicate = await bookOrdersViaApi(
      client,
      {
        orderIds: [second],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [second]: "1500.00" },
      },
      { fetch: duplicateFetch.fetchImpl, env: envFor("LEO_103"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.match(duplicate.failed[0]?.error ?? "", /already used/);
    assert.match(duplicate.failed[0]?.error ?? "", /#920104/);
    const secondShipments = await client.query(
      `SELECT 1 FROM shipment_orders WHERE order_id = $1::bigint AND is_active`,
      [second],
    );
    assert.equal(secondShipments.rowCount, 0);

    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("should not book");
    };
    const again = await bookOrdersViaApi(
      client,
      {
        orderIds: [first],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [first]: "1500.00" },
      },
      { fetch: fetchImpl, env: envFor("LEO_103") },
    );
    assert.equal(called, false);
    assert.match(again.failed[0]?.error ?? "", /active shipment/);
  });

  it("books siblings as one parcel with the summed COD and each order on its own when asked", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-104", "LEO_104");
    const left = await confirmedOrder("#920106", "03009201006", { sale: "1000.00", advance: "0.00" });
    const right = await confirmedOrder("#920107", "03009201007", {
      sale: "800.00",
      advance: "300.00",
      shipPhone: "03009201006",
    });
    const user = await actor();
    const together = citiesAndBook("MX7592000106");
    const summed = await bookOrdersViaApi(
      client,
      {
        orderIds: [left, right],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [left]: "1000.00", [right]: "500.00" },
      },
      { fetch: together.fetchImpl, env: envFor("LEO_104"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(summed.booked.length, 1);
    assert.match(together.calls.find((call) => call.url.includes("bookPacket"))?.body ?? "", /booked_packet_collect_amount=1500\.00/);
    const cod = await client.query<{ cod: string }>(
      `SELECT cod_amount::text AS cod FROM shipments WHERE cn = 'MX7592000106'`,
    );
    assert.equal(cod.rows[0]?.cod, "1500.00");
    assert.equal((await orderStatus(left)).status, "confirmed");
    assert.equal((await orderStatus(right)).status, "confirmed");

    const third = await confirmedOrder("#920108", "03009201008", { sale: "400.00", advance: "0.00" });
    const fourth = await confirmedOrder("#920109", "03009201009", { sale: "250.00", advance: "0.00" });
    let n = 0;
    const eachFetch = createFetch((call) => {
      if (call.url.includes("getAllCities")) {
        return { status: 200, body: JSON.stringify({ status: 1, city_list: [{ id: "42", name: "Lahore" }] }) };
      }
      n += 1;
      if (n === 1) {
        return { status: 200, body: JSON.stringify({ status: 1, error: 0, track_number: "MX7592000108" }) };
      }
      return { status: 200, body: JSON.stringify({ status: 0, error: "rider full" }) };
    });
    const split = await bookOrdersViaApi(
      client,
      {
        orderIds: [third, fourth],
        accountId,
        mode: "each",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [third]: "400.00", [fourth]: "250.00" },
      },
      { fetch: eachFetch.fetchImpl, env: envFor("LEO_104"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(split.booked.length, 1);
    assert.equal(split.booked[0]?.cn, "MX7592000108");
    assert.match(split.failed[0]?.error ?? "", /rider full/);
    assert.equal((await orderStatus(third)).status, "confirmed");
    assert.equal((await orderStatus(fourth)).status, "confirmed");
    const fourthShipment = await client.query(
      `SELECT 1 FROM shipment_orders WHERE order_id = $1::bigint`,
      [fourth],
    );
    assert.equal(fourthShipment.rowCount, 0);
  });

  it("does not call the courier when the shown COD is not the order COD", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-105", "LEO_105");
    const orderId = await confirmedOrder("#920110", "03009201010");
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("should not book");
    };
    const outcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [orderId],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: await actor(),
        expectedCod: { [orderId]: "1.00" },
      },
      { fetch: fetchImpl, env: envFor("LEO_105") },
    );
    assert.equal(called, false);
    assert.match(outcome.failed[0]?.error ?? "", /COD changed/);
  });

  it("cancels an API booking and leaves the order confirmed, and ignores a courier rejection", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-106", "LEO_106");
    const orderId = await confirmedOrder("#920111", "03009201011");
    const user = await actor();
    const booked = citiesAndBook("MX7592000111");
    const outcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [orderId],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [orderId]: "1500.00" },
      },
      { fetch: booked.fetchImpl, env: envFor("LEO_106"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    const shipmentId = outcome.booked[0]?.shipmentId ?? "";
    const denied = createFetch(() => ({ status: 200, body: JSON.stringify({ status: 0, error: "already picked" }) }));
    const rejected = await cancelApiBooking(
      client,
      { shipmentId, actorId: user },
      { fetch: denied.fetchImpl, env: envFor("LEO_106"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(rejected.ok, false);
    const still = await client.query<{ status: string; active: boolean }>(
      `
      SELECT s.status::text AS status, so.is_active AS active
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(still.rows[0]?.status, "booked");
    assert.equal(still.rows[0]?.active, true);

    const accepted = createFetch(() => ({ status: 200, body: JSON.stringify({ status: 1, error: 0 }) }));
    const cancelled = await cancelApiBooking(
      client,
      { shipmentId, actorId: user },
      { fetch: accepted.fetchImpl, env: envFor("LEO_106"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(cancelled.ok, true);
    const after = await client.query<{ status: string; active: boolean }>(
      `
      SELECT s.status::text AS status, so.is_active AS active
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(after.rows[0]?.status, "cancelled");
    assert.equal(after.rows[0]?.active, false);
    assert.equal((await orderStatus(orderId)).status, "confirmed");
    const log = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM courier_api_calls WHERE action = 'cancel' AND shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(log.rows[0]?.n, 2);
  });

  it("does not call TCS cancel when the URL is unset", async () => {
    const accountId = await openAccount("tcs", "EX-BOOK-107", "TCS_107");
    const orderId = await confirmedOrder("#920112", "03009201012");
    const user = await actor();
    await client.query(
      `
      SELECT book_api_shipment(
        ARRAY[$1::bigint],
        (SELECT courier_id FROM courier_accounts WHERE id = $2::bigint),
        $2::bigint,
        '100000920012'::text,
        $3::bigint,
        NULL::text,
        NULL::text,
        1::smallint,
        500,
        'Lahore'::text
      )
      `,
      [orderId, accountId, user],
    );
    const shipment = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM shipments WHERE cn = '100000920012'`,
    );
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("should not cancel");
    };
    const result = await cancelApiBooking(
      client,
      { shipmentId: shipment.rows[0]?.id ?? "", actorId: user },
      { fetch: fetchImpl, env: testEnv({ TCS_107_CLIENT_ID: "id", TCS_107_CLIENT_SECRET: "secret" }) },
    );
    assert.equal(called, false);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /TCS_CANCEL_URL/);
  });

  it("saves a courier loadsheet without dispatching, and keeps the manual path when Trax has no URL", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-108", "LEO_108");
    const orderId = await confirmedOrder("#920113", "03009201013");
    const user = await actor();
    await client.query(
      `
      SELECT book_api_shipment(
        ARRAY[$1::bigint],
        (SELECT courier_id FROM courier_accounts WHERE id = $2::bigint),
        $2::bigint,
        'MX7592000113'::text,
        $3::bigint,
        'ref-113'::text,
        NULL::text,
        1::smallint,
        500,
        'Lahore'::text
      )
      `,
      [orderId, accountId, user],
    );
    const shipment = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM shipments WHERE cn = 'MX7592000113'`,
    );
    const { fetchImpl } = citiesAndBook("MX7592000113");
    const generated = await generateApiLoadsheet(
      client,
      { shipmentIds: [shipment.rows[0]?.id ?? ""], actorId: user },
      { fetch: fetchImpl, env: envFor("LEO_108"), maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(generated.ok, true);
    if (!generated.ok) return;
    const sheet = await client.query<{ challan: string; slip: string; status: string }>(
      `
      SELECT l.courier_challan_no AS challan, l.courier_slip_url AS slip, l.status::text AS status
      FROM loadsheets AS l
      WHERE l.id = $1::bigint
      `,
      [generated.loadsheetId],
    );
    assert.equal(sheet.rows[0]?.challan, "8074999");
    assert.equal(sheet.rows[0]?.slip, "https://courier.test/leopards/load");
    assert.equal(sheet.rows[0]?.status, "open");
    assert.equal((await orderStatus(orderId)).status, "confirmed");

    const traxAccount = await openAccount("trax", "EX-BOOK-109", "TRAX_109");
    const traxOrder = await confirmedOrder("#920114", "03009201014");
    await client.query(
      `
      SELECT book_api_shipment(
        ARRAY[$1::bigint],
        (SELECT courier_id FROM courier_accounts WHERE id = $2::bigint),
        $2::bigint,
        '150000920014'::text,
        $3::bigint,
        NULL::text,
        NULL::text,
        1::smallint,
        500,
        'Lahore'::text
      )
      `,
      [traxOrder, traxAccount, user],
    );
    const traxShipment = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM shipments WHERE cn = '150000920014'`,
    );
    let called = false;
    const blockedFetch: typeof fetch = async () => {
      called = true;
      throw new Error("should not generate");
    };
    const manual = await generateApiLoadsheet(
      client,
      { shipmentIds: [traxShipment.rows[0]?.id ?? ""], actorId: user },
      { fetch: blockedFetch, env: testEnv({ TRAX_109_API_KEY: "fixture-trax-key" }) },
    );
    assert.equal(called, false);
    assert.equal(manual.ok, false);
    if (manual.ok) return;
    assert.match(manual.error, /manual loadsheet/);
  });

  it("books a Sonic-labelled parcel through the Trax adapter and leaves Trax booking unchanged", async () => {
    const accountId = await openAccount("trax", "EX-BOOK-SONIC", "TRAX_SONIC");
    const sonicOrder = await confirmedOrder("#920201", "03009202001");
    const traxOrder = await confirmedOrder("#920202", "03009202002");
    const user = await actor();
    const env = testEnv({
      TRAX_SONIC_API_KEY: "fixture-trax-key",
      TRAX_CITIES_URL: "https://courier.test/trax/cities",
      TRAX_BOOK_URL: "https://courier.test/trax/book",
      TRAX_PICKUP_ADDRESS_ID: "15",
      TRAX_PRODUCT_TYPE_ID: "24",
      TRAX_SERVICE_TYPE_ID: "1",
      TRAX_SHIPPING_MODE_ID: "1",
      TRAX_CHARGES_MODE_ID: "4",
      TRAX_PAYMENT_MODE_COD: "1",
      TRAX_PAYMENT_MODE_PREPAID: "2",
    });
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("/cities")) {
        return { status: 200, body: JSON.stringify({ status: 0, cities: [{ id: 56, name: "Lahore" }] }) };
      }
      const cn = call.body?.includes("#920201") ? "150000920201" : "150000920202";
      return { status: 200, body: JSON.stringify({ status: 0, message: "booked", tracking_number: cn }) };
    });

    const sonicBook = await bookingAdapter("sonic")?.bookShipment(
      { ...parcel, orderRef: "#920201", accountNo: "EX-BOOK-SONIC" },
      secrets({ API_KEY: "fixture-trax-key" }),
      ctx(fetchImpl, env),
    );
    assert.equal(sonicBook?.ok, true);
    if (!sonicBook?.ok) return;
    await client.query(
      `
      SELECT book_api_shipment(
        ARRAY[$1::bigint],
        (SELECT id FROM couriers WHERE code = 'sonic'),
        $2::bigint,
        $3::text,
        $4::bigint,
        NULL::text,
        NULL::text,
        1::smallint,
        500,
        'Lahore'::text
      )
      `,
      [sonicOrder, accountId, sonicBook.cn, user],
    );
    const sonicRow = await client.query<{ code: string; account_no: string; source: string }>(
      `
      SELECT c.code, a.account_no, s.booking_source::text AS source
      FROM shipments AS s
      JOIN couriers AS c ON c.id = s.courier_id
      JOIN courier_accounts AS a ON a.id = s.courier_account_id
      WHERE s.cn = '150000920201'
      `,
    );
    assert.deepEqual(sonicRow.rows[0], { code: "sonic", account_no: "EX-BOOK-SONIC", source: "api" });

    const traxOutcome = await bookOrdersViaApi(
      client,
      {
        orderIds: [traxOrder],
        accountId,
        mode: "one",
        pieces: 1,
        weightGrams: 500,
        actorId: user,
        expectedCod: { [traxOrder]: "1500.00" },
      },
      { fetch: fetchImpl, env, maxAttempts: 1, backoffMs: 1, gapMs: 0, timeoutMs: 1000 },
    );
    assert.equal(traxOutcome.failed.length, 0);
    assert.equal(traxOutcome.booked[0]?.cn, "150000920202");
    const traxRow = await client.query<{ code: string }>(
      `SELECT c.code FROM shipments AS s JOIN couriers AS c ON c.id = s.courier_id WHERE s.cn = '150000920202'`,
    );
    assert.equal(traxRow.rows[0]?.code, "trax");
    assert.equal(calls.every((call) => new URL(call.url).host === "courier.test"), true);
    assert.equal(calls.some((call) => call.url.includes("/trax/book")), true);
    const live = await client.query<{ api_enabled: boolean; booking: boolean }>(
      `SELECT api_enabled, booking_api_enabled AS booking FROM courier_accounts WHERE account_no = '002272'`,
    );
    assert.equal(live.rows[0]?.api_enabled, false);
    assert.equal(live.rows[0]?.booking, false);
  });

  it("turns booking on without turning tracking on, and rejects a booking ref on a manual CN", async () => {
    const accountId = await openAccount("leopards", "EX-BOOK-110", "LEO_110", false);
    const user = await actor();
    await setBookingApiEnabled(client, { accountId, enabled: true, credentialRef: "LEO_110", actorId: user });
    const row = await client.query<{ booking: boolean; tracking: boolean }>(
      `SELECT booking_api_enabled AS booking, api_enabled AS tracking FROM courier_accounts WHERE id = $1::bigint`,
      [accountId],
    );
    assert.equal(row.rows[0]?.booking, true);
    assert.equal(row.rows[0]?.tracking, false);
    const audit = await client.query<{ reason: string }>(
      `
      SELECT reason FROM audit_log
      WHERE table_name = 'courier_accounts' AND row_id = $1::bigint
      ORDER BY id DESC LIMIT 1
      `,
      [accountId],
    );
    assert.match(audit.rows[0]?.reason ?? "", /Booking API turned on/);
    await expectSqlError(
      `UPDATE courier_accounts SET booking_api_enabled = true, api_credential_ref = NULL WHERE id = $1::bigint`,
      [accountId],
      /courier_accounts_booking_ref/,
    );

    const orderId = await confirmedOrder("#920115", "03009201015");
    const shipment = await client.query<{ id: string }>(
      `
      SELECT book_shipment(
        ARRAY[$1::bigint], 'courier',
        (SELECT id FROM couriers WHERE code = 'leopards'),
        NULL, 'MX7592000115', false, NULL, $2::bigint
      )::text AS id
      `,
      [orderId, user],
    );
    await expectSqlError(
      `UPDATE shipments SET courier_booking_ref = 'should-fail' WHERE id = $1::bigint`,
      [shipment.rows[0]?.id],
      /shipments_api_booking_ref/,
    );
  });

  async function expectSqlError(sql: string, params: unknown[], pattern: RegExp): Promise<void> {
    await client.query("SAVEPOINT expect_sql");
    try {
      await client.query(sql, params);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT expect_sql");
      await client.query("RELEASE SAVEPOINT expect_sql");
      assert.match(error instanceof Error ? error.message : String(error), pattern);
      return;
    }
    await client.query("RELEASE SAVEPOINT expect_sql");
    assert.fail("expected a database error");
  }
});
