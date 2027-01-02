import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { mapUnknownCourierStatus, syncCourierTracking } from "../src/lib/courier-sync";
import { MNP_CREDENTIAL_REF, readCourierCredentials, readCourierTrackingCredentials } from "../src/lib/couriers/credentials";
import { courierFetch } from "../src/lib/couriers/http";
import { leopardsAdapter, LEOPARDS_TRACK_URL } from "../src/lib/couriers/leopards";
import { mnpAdapter, MNP_PUBLIC_TRACK_URL, MNP_TRACK_URL } from "../src/lib/couriers/mnp";
import { postexAdapter, POSTEX_TRACK_URL } from "../src/lib/couriers/postex";
import { tcsAdapter, TCS_AUTH_URL, TCS_TRACK_URL } from "../src/lib/couriers/tcs";
import { trackingAdapter } from "../src/lib/couriers/index";
import { traxAdapter, TRAX_TRACK_URL } from "../src/lib/couriers/trax";
import { parseMnpTimestamp, parsePktTimestamp, parsePostexTimestamp } from "../src/lib/couriers/time";
import type { CourierSecrets, TrackContext } from "../src/lib/couriers/types";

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
    const call: Call = {
      url: String(input),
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

function ctx(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = process.env): TrackContext {
  return {
    fetch: fetchImpl,
    sleep: async () => {},
    timeoutMs: 1000,
    maxAttempts: 3,
    backoffMs: 5,
    gapMs: 0,
    env,
  };
}

function secrets(values: Record<string, string>): CourierSecrets {
  return { ref: "FIXTURE", values, secretValues: Object.values(values) };
}

function assertTrackingRead(url: string): void {
  const path = new URL(url).pathname.toLowerCase();
  assert.match(path, /track/);
  assert.doesNotMatch(path, /cancel|create-order|insertbooking|generateloadsheet|payment-status/);
}

describe("courier tracking adapters", () => {
  it("reads a Karachi timestamp when the courier omits the zone", () => {
    const parsed = parsePktTimestamp("2026-11-12 18:05:00");
    assert.equal(parsed?.toISOString(), "2026-11-12T13:05:00.000Z");
    assert.equal(parsePktTimestamp("Thursday Oct 17, 2024 12:58")?.toISOString(), "2024-10-17T07:58:00.000Z");
    assert.equal(parsePktTimestamp("not a time"), null);
  });

  it("reads M&P TransactionTime as month/day in Karachi", () => {
    assert.equal(parseMnpTimestamp("12/26/2026 16:00:00")?.toISOString(), "2026-12-26T11:00:00.000Z");
    assert.equal(parseMnpTimestamp("12/14/2026 17:35:47")?.toISOString(), "2026-12-14T12:35:47.000Z");
    assert.equal(parseMnpTimestamp("02/20/2025 11:49:14")?.toISOString(), "2025-02-20T06:49:14.000Z");
    assert.equal(parsePktTimestamp("12/26/2026 16:00:00"), null);
    assert.equal(parseMnpTimestamp("01/02/2027 12:04:06")?.toISOString(), "2027-01-02T07:04:06.000Z");
    assert.equal(parsePktTimestamp("01/02/2027 12:04:06")?.toISOString(), "2027-02-01T07:04:06.000Z");
    assert.equal(parsePostexTimestamp("2026-12-16T16:43:49.000+0500")?.toISOString(), "2026-12-16T11:43:49.000Z");
  });

  it("retries 429 and does not retry a 400", async () => {
    const waits: number[] = [];
    const { fetchImpl, calls } = createFetch((_call, index) =>
      index === 1 ? { status: 429, body: "{}" } : { status: 200, body: '{"ok":true}' },
    );
    const response = await courierFetch(
      { ...ctx(fetchImpl), sleep: async (ms) => { waits.push(ms); }, backoffMs: 25 },
      { url: "https://courier.test/leopards/track", method: "POST", headers: {} },
    );
    assert.equal(response.status, 200);
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, [25]);

    const once = createFetch(() => ({ status: 400, body: '{"no":true}' }));
    const denied = await courierFetch(ctx(once.fetchImpl), {
      url: "https://courier.test/leopards/track",
      method: "POST",
      headers: {},
    });
    assert.equal(denied.status, 400);
    assert.equal(once.calls.length, 1);
  });

  it("names a missing variable and does not read a secret into the error", () => {
    const missing = readCourierCredentials("leopards", "LEOPARDS_EX", testEnv({ LEOPARDS_EX_API_KEY: "fixture-key" }));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.deepEqual(missing.missing, ["LEOPARDS_EX_API_PASSWORD"]);

    const ready = readCourierTrackingCredentials(
      "mnp",
      MNP_CREDENTIAL_REF,
      testEnv({ MNP_USERNAME: "fixture-mnp-user", MNP_PASSWORD: "fixture-mnp-password" }),
    );
    assert.equal(ready.ok, true);
    if (ready.ok) {
      assert.equal(ready.secrets.values.USERNAME, "fixture-mnp-user");
      assert.equal(ready.secrets.values.PASSWORD, "fixture-mnp-password");
    }
    const blank = testEnv();
    delete blank.MNP_USERNAME;
    delete blank.MNP_PASSWORD;
    const publicMode = readCourierTrackingCredentials("mnp", MNP_CREDENTIAL_REF, blank);
    assert.equal(publicMode.ok, true);
    if (publicMode.ok) assert.deepEqual(publicMode.secrets.values, {});
    const bookingStillNeedsSecrets = readCourierCredentials("mnp", MNP_CREDENTIAL_REF, blank);
    assert.equal(bookingStillNeedsSecrets.ok, false);
    const half = readCourierTrackingCredentials("mnp", MNP_CREDENTIAL_REF, { ...blank, MNP_USERNAME: "only-user" });
    assert.equal(half.ok, false);
    if (!half.ok) assert.deepEqual(half.missing, ["MNP_PASSWORD"]);
  });

  it("tracks Leopards packets and does not book", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        status: 1,
        error: 0,
        packet_list: [
          {
            track_number: "MX7591000091",
            booked_packet_status: "In Transit",
            booking_date: "2026-11-12",
            "Tracking Detail": [
              { Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:05:00", Location: "Lahore" },
              { Status: "In Transit", Activity_Date: "2026-11-13", Activity_Time: "09:40:00", Location: "Multan" },
            ],
          },
        ],
      }),
    }));
    const results = await leopardsAdapter.trackShipments(
      ["MX7591000091"],
      secrets({ API_KEY: "fixture-leo-key", API_PASSWORD: "fixture-leo-password" }),
      ctx(fetchImpl),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.url, LEOPARDS_TRACK_URL);
    assertTrackingRead(calls[0]?.url ?? "");
    assert.match(calls[0]?.body ?? "", /track_numbers=MX7591000091/);
    assert.equal(results[0]?.error, null);
    assert.deepEqual(
      results[0]?.events.map((event) => event.courierStatusRaw),
      ["Picked Up", "In Transit"],
    );
    assert.equal(results[0]?.events[0]?.eventAt.toISOString(), "2026-11-12T13:05:00.000Z");
    assert.equal(results[0]?.events[0]?.location, "Lahore");
  });

  it("tracks a PostEx bulk response and redacts the token", async () => {
    const token = "fixture-postex-token-9001";
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("bad")) {
        return { status: 200, body: JSON.stringify({ statusCode: "401", statusMessage: `rejected ${token}` }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          statusCode: "200",
          statusMessage: "SUCCESSFULLY OPERATED",
          dist: [
            {
              trackingNumber: "26623000000158",
              message: "SUCCESSFULLY OPERATED",
              trackingResponse: {
                trackingNumber: "26623000000158",
                transactionStatus: "En-Route to Lahore warehouse",
                transactionDate: "2026-10-12T17:25:41.000+0500",
                transactionStatusHistory: [
                  {
                    transactionStatusMessage: "At ASA HUB Warehouse",
                    transactionStatusMessageCode: "0001",
                    updatedAt: "2026-12-16T16:43:49.000+0500",
                  },
                  {
                    transactionStatusMessage: "Departed to PostEx. Warehouse",
                    transactionStatusMessageCode: "0031",
                    updatedAt: "2026-12-22T16:31:44.000+0500",
                  },
                  {
                    transactionStatusMessage: "Received at MUL Warehouse",
                    transactionStatusMessageCode: "0003",
                    updatedAt: "2026-12-23T10:00:00.000+0500",
                  },
                ],
              },
            },
          ],
        }),
      };
    });
    const ok = await postexAdapter.trackShipments(
      ["26623000000158"],
      secrets({ TOKEN: token }),
      ctx(fetchImpl, testEnv({ POSTEX_TRACK_URL: "https://courier.test/postex/track-bulk-order" })),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "GET");
    assert.match(calls[0]?.url ?? "", /TrackingNumbers=26623000000158/);
    assert.equal(calls[0]?.headers.token, token);
    assertTrackingRead(calls[0]?.url ?? "");
    assert.deepEqual(
      ok[0]?.events.map((event) => event.courierStatusRaw),
      [
        "At ASA HUB Warehouse",
        "Departed to PostEx. Warehouse",
        "Received at MUL Warehouse",
        "En-Route to Lahore warehouse",
      ],
    );
    assert.equal(ok[0]?.events[0]?.eventAt.toISOString(), "2026-12-16T11:43:49.000Z");

    const bad = await postexAdapter.trackShipments(
      ["21623000000902"],
      secrets({ TOKEN: token }),
      ctx(fetchImpl, testEnv({ POSTEX_TRACK_URL: "https://courier.test/postex/bad" })),
    );
    assert.equal(bad[0]?.events.length, 0);
    assert.match(bad[0]?.error ?? "", /rejected/);
    assert.doesNotMatch(bad[0]?.error ?? "", /fixture-postex-token-9001/);
    assert.equal(POSTEX_TRACK_URL.includes("track-bulk-order"), true);
  });

  it("falls back to PostEx track-order when bulk history is missing, and notes an unbooked CN", async () => {
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("/track-order/26623000000158")) {
        return {
          status: 200,
          body: JSON.stringify({
            statusCode: "200",
            statusMessage: "SUCCESSFULLY OPERATED",
            dist: {
              trackingNumber: "26623000000158",
              transactionStatus: "En-Route to Lahore warehouse",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "At ASA HUB Warehouse",
                  transactionStatusMessageCode: "0001",
                  updatedAt: "2026-12-16T16:43:49.000+0500",
                },
              ],
            },
          }),
        };
      }
      if (call.url.includes("/track-order/22623000000070")) {
        return {
          status: 200,
          body: JSON.stringify({
            statusCode: "200",
            dist: { trackingNumber: "22623000000070", transactionStatus: "Unbooked", transactionStatusHistory: [] },
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          statusCode: "200",
          dist: [
            { trackingNumber: "26623000000158", message: "SUCCESSFULLY OPERATED", trackingResponse: { trackingNumber: "26623000000158" } },
            { trackingNumber: "22623000000070", message: "Unbooked", trackingResponse: null },
          ],
        }),
      };
    });
    const results = await postexAdapter.trackShipments(
      ["26623000000158", "22623000000070"],
      secrets({ TOKEN: "fixture-postex-token" }),
      ctx(
        fetchImpl,
        testEnv({
          POSTEX_TRACK_URL: "https://courier.test/postex/track-bulk-order",
          POSTEX_TRACK_ORDER_URL: "https://courier.test/postex/track-order",
        }),
      ),
    );
    assert.equal(calls.some((call) => call.url.includes("/track-order/26623000000158")), true);
    assert.equal(results[0]?.events[0]?.courierStatusRaw, "At ASA HUB Warehouse");
    assert.equal(results[1]?.events.length, 0);
    assert.match(results[1]?.error ?? "", /no tracking history/);
  });

  it("tracks Trax one CN at a time", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        status: 0,
        message: "Success",
        details: {
          tracking_number: "12345678901234",
          tracking_history: [
            { status: "Shipment - Booked", date_time: "2026-11-12 10:00:00", location: "Lahore" },
          ],
        },
      }),
    }));
    const results = await traxAdapter.trackShipments(
      ["12345678901234"],
      secrets({ API_KEY: "fixture-trax-key" }),
      ctx(fetchImpl, testEnv({ TRAX_TRACK_URL: "https://courier.test/trax/shipment/track" })),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.headers.authorization, "fixture-trax-key");
    assert.match(calls[0]?.url ?? "", /tracking_number=12345678901234/);
    assert.match(calls[0]?.url ?? "", /type=0/);
    assertTrackingRead(calls[0]?.url ?? "");
    assert.equal(results[0]?.events[0]?.courierStatusRaw, "Shipment - Booked");
    assert.equal(TRAX_TRACK_URL, "https://sonic.pk/api/shipment/track");
    assert.equal(trackingAdapter("sonic"), traxAdapter);
    assert.equal(trackingAdapter("trax"), traxAdapter);
  });

  it("tracks TCS checkpoints after the auth call", async () => {
    const { fetchImpl, calls } = createFetch((call) => {
      if (call.url.includes("/auth/")) {
        return { status: 200, body: JSON.stringify({ status: true, code: "0200", result: { accessToken: "fixture-tcs-bearer" } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          message: "SUCCESS",
          deliveryinfo: [{ consignmentno: "100000000901", datetime: "Thursday Oct 17, 2024 12:58", station: "BAGH", status: "Delivered" }],
          checkpoints: [
            { consignmentno: "100000000901", datetime: "Thursday Oct 17, 2024 09:35", status: "Out For Delivery" },
            { consignmentno: "100000000901", datetime: "Thursday Oct 17, 2024 12:58", status: "Shipment Delivered", recievedby: "IMROOZ" },
          ],
        }),
      };
    });
    const results = await tcsAdapter.trackShipments(
      ["100000000901"],
      secrets({ CLIENT_ID: "fixture-tcs-id", CLIENT_SECRET: "fixture-tcs-secret" }),
      ctx(fetchImpl, testEnv({
        TCS_AUTH_URL: "https://courier.test/tcs/auth/api/auth",
        TCS_TRACK_URL: "https://courier.test/tcs/tracking/GetDynamicTrackDetail",
      })),
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0]?.url ?? "", /clientsecret=fixture-tcs-secret/);
    assert.equal(calls[1]?.method, "GET");
    assert.match(calls[1]?.body ?? "", /100000000901/);
    assert.equal(calls[1]?.headers.authorization, "Bearer fixture-tcs-bearer");
    assertTrackingRead(calls[1]?.url ?? "");
    assert.deepEqual(
      results[0]?.events.map((event) => [event.courierStatusRaw, event.location]),
      [
        ["Out For Delivery", null],
        ["Shipment Delivered", "BAGH"],
      ],
    );
    assert.equal(TCS_AUTH_URL.includes("ociconnect.tcscourier.com"), true);
    assert.equal(TCS_TRACK_URL.includes("GetDynamicTrackDetail"), true);
  });

  it("tracks one M&P CN on the public endpoint when credentials are missing", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify([
        {
          isSuccess: "true",
          message: "Consignment Number Valid",
          tracking_Details: [
            {
              ConsignmentNumber: "564152610002496",
              OriginCity: "MULTAN",
              DestinationCity: "RAWALPINDI",
              CNTrackingDetail: [
                {
                  TrackingTagID: "10",
                  TransactionTime: "12/21/2026 15:32:45",
                  Location: "RAWALPINDI",
                  TrackingStatus: "Delivered",
                  TrackingNarration: "The shipment has been delivered at the consignee's address and has been recieved by Ali",
                  Event: null,
                },
                {
                  TrackingTagID: "1",
                  TransactionTime: "12/19/2026 13:30:50",
                  Location: "MULTAN",
                  TrackingStatus: "Booked",
                  TrackingNarration: "Your order has been placed. It will be packed and prepared for shipment.",
                  Event: null,
                },
              ],
            },
          ],
        },
      ]),
    }));
    const results = await mnpAdapter.trackShipments(
      ["564152610002496"],
      { ref: MNP_CREDENTIAL_REF, values: {}, secretValues: [] },
      ctx(fetchImpl, testEnv({ MNP_PUBLIC_TRACK_URL: "https://courier.test/mnp/CNTracking" })),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "GET");
    assert.match(calls[0]?.url ?? "", /consignment=564152610002496/);
    assert.match(calls[0]?.url ?? "", /id=4/);
    assert.equal(calls[0]?.body, null);
    assertTrackingRead(calls[0]?.url ?? "");
    assert.equal(results[0]?.error, null);
    assert.deepEqual(
      results[0]?.events.map((event) => event.courierStatusRaw),
      ["Delivered", "Booked"],
    );
    assert.equal(results[0]?.events[0]?.eventAt.toISOString(), "2026-12-21T10:32:45.000Z");
    assert.equal(results[0]?.events[0]?.location, "RAWALPINDI");
    assert.equal(MNP_PUBLIC_TRACK_URL.includes("CNTracking"), true);
  });

  it("tracks M&P CNs on the authenticated bulk endpoint when credentials exist", async () => {
    const { fetchImpl, calls } = createFetch(() => ({
      status: 200,
      body: JSON.stringify([
        {
          isSuccess: "true",
          message: "Consignment Number Valid",
          orderReferenceIdList: ["Succesfull"],
          tracking_Details: [
            {
              ConsignmentNumber: "564152610002431",
              OrderId: "fixture-order",
              OriginCity: "MULTAN",
              BookingDate: "14 Dec 2026",
              CODAmount: "3750",
              Weight: "1",
              Pieces: "1",
              DestinationCity: "LAHORE",
              ServiceType: "Overnight",
              PaymentID: null,
              InstrumentNumber: null,
              PaymentDate: null,
              AmountPaid: "0",
              AdjustedPaymentID: "",
              AdjustedPaymentDate: "",
              CNTrackingDetail: [
                {
                  ConsignmentNumber: "564152610002431",
                  TrackingTagID: "1",
                  TransactionTime: "12/14/2026 17:35:47",
                  Location: null,
                  TrackingStatus: "Booked",
                  TrackingNarration: "Your order has been placed...",
                  Event: null,
                },
              ],
              CNTrackingInvDetail: [
                {
                  ConsignmentNumber: "564152610002431",
                  InvoiceNumber: null,
                  InvoiceDate: null,
                  AmountInvoiced: "0",
                  InvoiceType: "Courier Invoice",
                },
              ],
            },
            {
              ConsignmentNumber: "564152610002497",
              BookingDate: "19 Dec 2026",
              PaymentID: "should-not-be-read",
              AmountPaid: "3750",
              CNTrackingDetail: [
                {
                  TrackingTagID: "15",
                  TransactionTime: "12/29/2026 12:08:02",
                  Location: "MULTAN",
                  TrackingStatus: "Return to Vendor/Return to Shipper",
                  TrackingNarration: "The shipment has been returned at the shipper's address",
                  Event: null,
                },
                {
                  TrackingTagID: "16",
                  TransactionTime: "12/26/2026 12:53:24",
                  Location: "RAIWIND",
                  TrackingStatus: "Failed Delivered",
                  TrackingNarration: "Delivery of the shipment has been cancelled",
                  Event: null,
                },
              ],
            },
          ],
        },
      ]),
    }));
    const results = await mnpAdapter.trackShipments(
      ["564152610002431", "564152610002497"],
      secrets({ USERNAME: "fixture-mnp-user", PASSWORD: "fixture-mnp-password" }),
      {
        ...ctx(fetchImpl, testEnv({ MNP_TRACK_URL: "https://courier.test/mnp/Tracking/Bulk_Consignment_Tracking_New" })),
        accountNo: "18A675",
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    assert.match(calls[0]?.url ?? "", /Bulk_Consignment_Tracking_New/);
    assert.match(calls[0]?.body ?? "", /"AccountNo":"18A675"/);
    assert.match(calls[0]?.body ?? "", /"Username":"fixture-mnp-user"/);
    assert.match(calls[0]?.body ?? "", /564152610002431/);
    assert.match(calls[0]?.body ?? "", /fixture-mnp-password/);
    assert.doesNotMatch(calls[0]?.body ?? "", /InsertBooking/i);
    assert.doesNotMatch(calls[0]?.url ?? "", /CNTracking/);
    assertTrackingRead(calls[0]?.url ?? "");
    assert.equal(results[0]?.events[0]?.courierStatusRaw, "Booked");
    assert.equal(results[0]?.events[0]?.eventAt.toISOString(), "2026-12-14T12:35:47.000Z");
    assert.equal(results[0]?.events[0]?.location, null);
    assert.equal(results[1]?.events[0]?.courierStatusRaw, "Return to Vendor/Return to Shipper");
    assert.equal(results[1]?.events[1]?.courierStatusRaw, "Failed Delivered");
    assert.equal(MNP_TRACK_URL.includes("Bulk_Consignment_Tracking_New"), true);
  });

  it("treats an M&P isSuccess false payload as a tracking error", async () => {
    const { fetchImpl } = createFetch(() => ({
      status: 200,
      body: JSON.stringify([{ isSuccess: "false", message: "Consignment Number Invalid", tracking_Details: [] }]),
    }));
    const results = await mnpAdapter.trackShipments(
      ["564152610002000"],
      secrets({ USERNAME: "fixture-mnp-user", PASSWORD: "fixture-mnp-password" }),
      {
        ...ctx(fetchImpl, testEnv({ MNP_TRACK_URL: "https://courier.test/mnp/Tracking/Bulk_Consignment_Tracking_New" })),
        accountNo: "18A675",
      },
    );
    assert.equal(results[0]?.events.length, 0);
    assert.match(results[0]?.error ?? "", /Consignment Number Invalid/);
  });
});

describe("courier tracking sync", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-courier-tracking-test" });

  before(async () => {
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
  });

  async function actor(): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function courier(code: string): Promise<string> {
    const result = await client.query<{ id: string }>(`SELECT id::text AS id FROM couriers WHERE code = $1`, [code]);
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function silenceOtherAccounts(): Promise<void> {
    await client.query(`UPDATE courier_accounts SET api_enabled = false`);
  }

  async function openAccount(code: string, accountNo: string, ref: string): Promise<string> {
    const courierId = await courier(code);
    const result = await client.query<{ id: string }>(
      `
      INSERT INTO courier_accounts (
        courier_id, account_no, account_type, api_enabled, api_credential_ref, notes
      ) VALUES ($1::bigint, $2, 'cod', true, $3, 'EXAMPLE: tracking test')
      RETURNING id::text AS id
      `,
      [courierId, accountNo, ref],
    );
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function confirmedOrder(orderNo: string, phone: string): Promise<string> {
    const customer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name) VALUES ($1, 'Tracking test') RETURNING id::text AS id`,
      [phone],
    );
    const order = await client.query<{ id: string }>(
      `
      INSERT INTO orders (
        order_no, channel, customer_id, order_date, status, payment_mode, payment_status, sale_amount, advance_received, notes
      ) VALUES (
        $1, 'manual', $2::bigint, DATE '2026-11-12', 'confirmed', 'cod', 'remitted', 1500, 0, 'EXAMPLE: tracking test'
      )
      RETURNING id::text AS id
      `,
      [orderNo, customer.rows[0]?.id],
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

  async function stampHistory(orderId: string, at: string): Promise<void> {
    await client.query(`SELECT set_config('selection.import_date_repair', '1', true)`);
    await client.query(
      `UPDATE order_status_history SET changed_at = $2::timestamptz WHERE order_id = $1::bigint`,
      [orderId, at],
    );
    await client.query(`SELECT set_config('selection.import_date_repair', '', true)`);
  }

  async function book(orderId: string, accountId: string, cn: string, skuId?: string): Promise<string> {
    const user = await actor();
    if (skuId) {
      await client.query(
        `INSERT INTO order_lines (order_id, line_no, qty, sku_id) VALUES ($1::bigint, 1, 1, $2::bigint)`,
        [orderId, skuId],
      );
    } else {
      await client.query(
        `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1::bigint, 1, 1, 'EXAMPLE: tracking line')`,
        [orderId],
      );
    }
    const courierId = await client.query<{ id: string }>(
      `SELECT courier_id::text AS id FROM courier_accounts WHERE id = $1::bigint`,
      [accountId],
    );
    const shipment = await client.query<{ id: string }>(
      `
      SELECT book_shipment(
        ARRAY[$1::bigint], 'courier'::delivery_method, $2::bigint, $3::bigint, $4, false, NULL, $5::bigint
      )::text AS id
      `,
      [orderId, courierId.rows[0]?.id, accountId, cn, user],
    );
    const id = shipment.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  function leopardFetch(payloads: Record<string, unknown>) {
    return createFetch((call) => {
      assert.equal(new URL(call.url).host, "courier.test");
      const body = call.body ?? "";
      const cn = Object.keys(payloads).find((key) => body.includes(key));
      const packet = cn ? payloads[cn] : null;
      return {
        status: 200,
        body: JSON.stringify({
          status: 1,
          error: 0,
          packet_list: packet ? [packet] : [],
        }),
      };
    });
  }

  async function run(fetchImpl: typeof fetch, env: Record<string, string>) {
    return syncCourierTracking(client, {
      fetch: fetchImpl,
      trigger: "app",
      isolate: false,
      env: testEnv({
        LEOPARDS_TRACK_URL: "https://courier.test/leopards/trackBookedPacket/format/json/",
        POSTEX_TRACK_URL: "https://courier.test/postex/track-bulk-order",
        ...env,
      }),
      sleep: async () => {},
      gapMs: 0,
      backoffMs: 1,
      timeoutMs: 1000,
    });
  }

  async function orderState(orderId: string) {
    const result = await client.query<{ status: string; payment_status: string; flagged: boolean }>(
      `
      SELECT status::text AS status, payment_status::text AS payment_status,
             courier_returned_at IS NOT NULL AS flagged
      FROM orders WHERE id = $1::bigint
      `,
      [orderId],
    );
    return result.rows[0];
  }

  it("maps only verified wordings, including the spec prefixes", async () => {
    const leo = await courier("leopards");
    const rows = await client.query<{ raw: string; mapped: string | null }>(
      `
      SELECT raw, map_courier_status($1::bigint, raw)::text AS mapped
      FROM unnest($2::text[]) AS raw
      `,
      [
        leo,
        [
          "Delivered",
          "Arrived at Station in PESHAWAR",
          "Dispatched to Karachi",
          "Dispatched",
          "Hub scan pending review",
        ],
      ],
    );
    assert.deepEqual(rows.rows, [
      { raw: "Delivered", mapped: "delivered" },
      { raw: "Arrived at Station in PESHAWAR", mapped: "in_transit" },
      { raw: "Dispatched to Karachi", mapped: "in_transit" },
      { raw: "Dispatched", mapped: null },
      { raw: "Hub scan pending review", mapped: null },
    ]);
  });

  it("maps Leopards Return To Sender to returned and leaves earlier return wordings unmapped", async () => {
    const leo = await courier("leopards");
    const postex = await courier("postex");
    const rows = await client.query<{ raw: string; mapped: string | null }>(
      `
      SELECT raw, map_courier_status($1::bigint, raw)::text AS mapped
      FROM unnest($2::text[]) AS raw
      `,
      [leo, ["Return To Sender", "return to sender", "Ready for Return", "Return to Origin", "Returned"]],
    );
    assert.deepEqual(rows.rows, [
      { raw: "Return To Sender", mapped: "returned" },
      { raw: "return to sender", mapped: "returned" },
      { raw: "Ready for Return", mapped: null },
      { raw: "Return to Origin", mapped: null },
      { raw: "Returned", mapped: "returned" },
    ]);
    const other = await client.query<{ mapped: string | null }>(
      `SELECT map_courier_status($1::bigint, 'Return To Sender')::text AS mapped`,
      [postex],
    );
    assert.equal(other.rows[0]?.mapped, null);

    await client.query(
      `
      INSERT INTO courier_status_map (
        courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
      )
      SELECT id, 'Return To Sender', 'returned', 'exact', true, 'idempotent fixture'
      FROM couriers WHERE code = 'leopards'
      ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING
      `,
    );
    const again = await client.query<{ mapped: string | null }>(
      `SELECT map_courier_status($1::bigint, 'Return To Sender')::text AS mapped`,
      [leo],
    );
    assert.equal(again.rows[0]?.mapped, "returned");
  });

  it("applies Leopards Return To Sender as returned and does not treat Ready for Return as returned", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-109", "LEOPARDS_EX_109");
    const returnOrder = await confirmedOrder("#919109", "03009191009");
    const readyOrder = await confirmedOrder("#919110", "03009191010");
    const returnShipment = await book(returnOrder, accountId, "MX7591000109");
    const readyShipment = await book(readyOrder, accountId, "MX7591000110");
    const payloads: Record<string, unknown> = {
      MX7591000109: {
        track_number: "MX7591000109",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:00:00" },
          { Status: "Return To Sender", Activity_Date: "2026-11-18", Activity_Time: "11:00:00", Location: "Lahore" },
        ],
      },
      MX7591000110: {
        track_number: "MX7591000110",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:00:00" },
          { Status: "Ready for Return", Activity_Date: "2026-11-16", Activity_Time: "10:00:00" },
        ],
      },
    };
    const first = createFetch((call) => {
      const body = call.body ?? "";
      const packets = Object.keys(payloads)
        .filter((cn) => body.includes(cn))
        .map((cn) => payloads[cn]);
      return {
        status: 200,
        body: JSON.stringify({ status: 1, error: 0, packet_list: packets }),
      };
    });
    const summary = await run(first.fetchImpl, {
      LEOPARDS_EX_109_API_KEY: "fixture-key",
      LEOPARDS_EX_109_API_PASSWORD: "fixture-password",
    });
    assert.equal(summary.unknownStatuses, 1);
    const statuses = await client.query<{ id: string; status: string }>(
      `SELECT id::text AS id, status::text AS status FROM shipments WHERE id IN ($1::bigint, $2::bigint) ORDER BY id`,
      [returnShipment, readyShipment],
    );
    assert.equal(statuses.rows.find((row) => row.id === returnShipment)?.status, "returned");
    assert.equal(statuses.rows.find((row) => row.id === readyShipment)?.status, "picked_up");
    assert.equal((await orderState(returnOrder))?.status, "dispatched");
    assert.equal((await orderState(returnOrder))?.flagged, true);
    assert.equal((await orderState(readyOrder))?.flagged, false);

    const delivered = leopardFetch({
      MX7591000110: {
        track_number: "MX7591000110",
        "Tracking Detail": [
          { Status: "Ready for Return", Activity_Date: "2026-11-16", Activity_Time: "10:00:00" },
          { Status: "Delivered", Activity_Date: "2026-11-17", Activity_Time: "15:00:00" },
        ],
      },
    });
    await run(delivered.fetchImpl, {
      LEOPARDS_EX_109_API_KEY: "fixture-key",
      LEOPARDS_EX_109_API_PASSWORD: "fixture-password",
    });
    const after = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [readyShipment],
    );
    assert.equal(after.rows[0]?.status, "delivered");
    assert.equal((await orderState(readyOrder))?.status, "delivered");
  });

  it("does not move a delivered shipment backward when Leopards later says Return To Sender", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-111", "LEOPARDS_EX_111");
    const orderId = await confirmedOrder("#919111", "03009191011");
    const shipmentId = await book(orderId, accountId, "MX7591000111");
    const first = leopardFetch({
      MX7591000111: {
        track_number: "MX7591000111",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:00:00" },
          { Status: "Delivered", Activity_Date: "2026-11-14", Activity_Time: "16:00:00" },
        ],
      },
    });
    await run(first.fetchImpl, {
      LEOPARDS_EX_111_API_KEY: "fixture-key",
      LEOPARDS_EX_111_API_PASSWORD: "fixture-password",
    });
    assert.equal((await orderState(orderId))?.status, "delivered");
    const user = await actor();
    await client.query(
      `SELECT record_api_tracking_event($1::bigint, timestamptz '2026-11-19 11:00:00+05', 'Return To Sender', 'Lahore', 'late-rts-919111', $2::bigint)`,
      [shipmentId, user],
    );
    const applied = await client.query<{ result: string }>(
      `SELECT apply_tracking_status($1::bigint, $2::bigint) AS result`,
      [shipmentId, user],
    );
    assert.equal(applied.rows[0]?.result, "held");
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "delivered");
    assert.equal((await orderState(orderId))?.status, "delivered");
  });

  it("dispatches from a pickup scan, delivers, and does not change payment status", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-101", "LEOPARDS_EX_101");
    const orderId = await confirmedOrder("#919101", "03009191001");
    const shipmentId = await book(orderId, accountId, "MX7591000101");
    const { fetchImpl, calls } = leopardFetch({
      MX7591000101: {
        track_number: "MX7591000101",
        booking_date: "2026-11-12",
        "Tracking Detail": [
          { Status: "Delivered", Activity_Date: "2026-11-14", Activity_Time: "16:00:00", Location: "Karachi" },
          { Status: "In Transit", Activity_Date: "2026-11-15", Activity_Time: "09:00:00", Location: "Hyderabad" },
        ],
      },
    });
    const summary = await run(fetchImpl, {
      LEOPARDS_EX_101_API_KEY: "fixture-key",
      LEOPARDS_EX_101_API_PASSWORD: "fixture-password",
    });
    assert.equal(calls.length, 1);
    assert.equal(summary.eventsInserted, 2);
    assert.match(summary.errorSummary ?? "", /did not move the shipment/);
    const shipment = await client.query<{ status: string; delivered: boolean }>(
      `SELECT status::text AS status, delivered_at IS NOT NULL AS delivered FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "delivered");
    assert.equal(shipment.rows[0]?.delivered, true);
    const order = await orderState(orderId);
    assert.equal(order?.status, "delivered");
    assert.equal(order?.payment_status, "remitted");
    assert.equal(order?.flagged, false);
    const history = await client.query<{ to_status: string; change_source: string }>(
      `
      SELECT to_status::text, change_source
      FROM order_status_history
      WHERE order_id = $1::bigint AND from_status IS NOT NULL
      ORDER BY id
      `,
      [orderId],
    );
    assert.deepEqual(history.rows, [
      { to_status: "dispatched", change_source: "courier" },
      { to_status: "delivered", change_source: "courier" },
    ]);
    const stock = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE source_key LIKE 'order_line:%:dispatch' AND source_ref LIKE '%MX7591000101%'`,
    );
    assert.equal(stock.rows[0]?.n, 0);

    const stored = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM shipment_tracking_events WHERE shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(stored.rows[0]?.n, 2);
    const again = leopardFetch({
      MX7591000101: {
        track_number: "MX7591000101",
        "Tracking Detail": [
          { Status: "Delivered", Activity_Date: "2026-11-14", Activity_Time: "16:00:00", Location: "Karachi" },
        ],
      },
    });
    const second = await run(again.fetchImpl, {
      LEOPARDS_EX_101_API_KEY: "fixture-key",
      LEOPARDS_EX_101_API_PASSWORD: "fixture-password",
    });
    assert.equal(second.shipmentsConsidered, 0);
    assert.equal(again.calls.length, 0);
    assert.equal((await orderState(orderId))?.status, "delivered");
  });

  it("sets returned by courier without receiving the parcel or changing payment", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-102", "LEOPARDS_EX_102");
    const orderId = await confirmedOrder("#919102", "03009191002");
    const shipmentId = await book(orderId, accountId, "MX7591000102");
    const { fetchImpl } = leopardFetch({
      MX7591000102: {
        track_number: "MX7591000102",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:00:00" },
          { Status: "Returned", Activity_Date: "2026-11-18", Activity_Time: "11:00:00", Location: "Lahore" },
        ],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_102_API_KEY: "fixture-key",
      LEOPARDS_EX_102_API_PASSWORD: "fixture-password",
    });
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "returned");
    const order = await orderState(orderId);
    assert.equal(order?.status, "dispatched");
    assert.equal(order?.flagged, true);
    assert.equal(order?.payment_status, "remitted");
    const listed = await client.query(
      `SELECT 1 FROM returns_courier_returned_not_received WHERE shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(listed.rowCount, 1);
    const receipts = await client.query(
      `SELECT 1 FROM return_receipts WHERE shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(receipts.rowCount, 0);
  });

  it("keeps an unknown wording on the review list and applies it only after a map", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-103", "LEOPARDS_EX_103");
    const orderId = await confirmedOrder("#919103", "03009191003");
    const shipmentId = await book(orderId, accountId, "MX7591000103");
    const payload = {
      MX7591000103: {
        track_number: "MX7591000103",
        "Tracking Detail": [
          { Status: "Fixture hub scan 919103", Activity_Date: "2026-11-13", Activity_Time: "08:15:00", Location: "Lahore" },
        ],
      },
    };
    const first = leopardFetch(payload);
    const summary = await run(first.fetchImpl, {
      LEOPARDS_EX_103_API_KEY: "fixture-key",
      LEOPARDS_EX_103_API_PASSWORD: "fixture-password",
    });
    assert.equal(summary.unknownStatuses, 1);
    const shipment = await client.query<{ status: string; mapped: string | null }>(
      `
      SELECT s.status::text AS status, e.mapped_status::text AS mapped
      FROM shipments AS s
      JOIN shipment_tracking_events AS e ON e.shipment_id = s.id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "booked");
    assert.equal(shipment.rows[0]?.mapped, null);
    assert.equal((await orderState(orderId))?.status, "confirmed");

    const review = await client.query<{ id: string }>(
      `
      SELECT id::text AS id FROM courier_status_reviews
      WHERE status = 'open' AND status_norm = 'fixture hub scan 919103'
        AND sample_shipment_id = $1::bigint
      `,
      [shipmentId],
    );
    const reviewId = review.rows[0]?.id;
    assert.ok(reviewId);
    const warning = await mapUnknownCourierStatus(client, {
      reviewId,
      mappedStatus: "picked_up",
      actorId: await actor(),
    });
    assert.equal(warning, null);
    const after = await client.query<{ status: string; mapped: string }>(
      `
      SELECT s.status::text AS status, e.mapped_status::text AS mapped
      FROM shipments AS s
      JOIN shipment_tracking_events AS e ON e.shipment_id = s.id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(after.rows[0]?.status, "picked_up");
    assert.equal(after.rows[0]?.mapped, "picked_up");
    assert.equal((await orderState(orderId))?.status, "dispatched");
  });

  it("stores a returned-before-pickup scan and does not guess a status", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-104", "LEOPARDS_EX_104");
    const orderId = await confirmedOrder("#919104", "03009191004");
    const shipmentId = await book(orderId, accountId, "MX7591000104");
    const { fetchImpl } = leopardFetch({
      MX7591000104: {
        track_number: "MX7591000104",
        "Tracking Detail": [{ Status: "Returned", Activity_Date: "2026-11-12", Activity_Time: "12:00:00" }],
      },
    });
    const summary = await run(fetchImpl, {
      LEOPARDS_EX_104_API_KEY: "fixture-key",
      LEOPARDS_EX_104_API_PASSWORD: "fixture-password",
    });
    assert.match(summary.errorSummary ?? "", /did not move the shipment/);
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "booked");
    assert.equal((await orderState(orderId))?.status, "confirmed");
    assert.equal((await orderState(orderId))?.flagged, false);
  });

  it("cancels a booking before pickup and leaves the order confirmed", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-105", "LEOPARDS_EX_105");
    const orderId = await confirmedOrder("#919105", "03009191005");
    const shipmentId = await book(orderId, accountId, "MX7591000105");
    const { fetchImpl } = leopardFetch({
      MX7591000105: {
        track_number: "MX7591000105",
        "Tracking Detail": [{ Status: "Cancelled", Activity_Date: "2026-11-12", Activity_Time: "13:00:00" }],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_105_API_KEY: "fixture-key",
      LEOPARDS_EX_105_API_PASSWORD: "fixture-password",
    });
    const shipment = await client.query<{ status: string; active: boolean }>(
      `
      SELECT s.status::text AS status, so.is_active AS active
      FROM shipments AS s
      JOIN shipment_orders AS so ON so.shipment_id = s.id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "cancelled");
    assert.equal(shipment.rows[0]?.active, false);
    assert.equal((await orderState(orderId))?.status, "confirmed");
  });

  it("skips an account that is off and blocks a pickup that would take stock below zero", async () => {
    await silenceOtherAccounts();
    const onId = await openAccount("leopards", "EX-TRACK-106", "LEOPARDS_EX_106");
    const offId = await client.query<{ id: string }>(
      `
      INSERT INTO courier_accounts (courier_id, account_no, api_enabled, notes)
      SELECT id, 'EX-TRACK-OFF', false, 'EXAMPLE: tracking test'
      FROM couriers WHERE code = 'leopards'
      RETURNING id::text AS id
      `,
    );
    const orderOn = await confirmedOrder("#919106", "03009191006");
    const orderOff = await confirmedOrder("#919107", "03009191007");
    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, name, notes) VALUES ('SEL-9191A', 'EXAMPLE tracking suit', 'EXAMPLE: tracking test') RETURNING id::text AS id`,
    );
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code, notes) VALUES ($1::bigint, 'SEL-9191A', 'EXAMPLE: tracking test') RETURNING id::text AS id`,
      [product.rows[0]?.id],
    );
    const skuId = sku.rows[0]?.id;
    assert.ok(skuId);
    const shipmentId = await book(orderOn, onId, "MX7591000106", skuId);
    await book(orderOff, offId.rows[0]?.id ?? "", "MX7591000107");
    const { fetchImpl, calls } = leopardFetch({
      MX7591000106: {
        track_number: "MX7591000106",
        "Tracking Detail": [{ Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:10:00" }],
      },
    });
    const summary = await run(fetchImpl, {
      LEOPARDS_EX_106_API_KEY: "fixture-key",
      LEOPARDS_EX_106_API_PASSWORD: "fixture-password",
    });
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0]?.body ?? "", /MX7591000107/);
    assert.match(summary.errorSummary ?? "", /Stock would go below 0/);
    const shipment = await client.query<{ status: string; events: number }>(
      `
      SELECT s.status::text AS status, count(e.id)::int AS events
      FROM shipments AS s
      LEFT JOIN shipment_tracking_events AS e ON e.shipment_id = s.id
      WHERE s.id = $1::bigint
      GROUP BY s.status
      `,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "booked");
    assert.equal(shipment.rows[0]?.events, 1);
    assert.equal((await orderState(orderOn))?.status, "confirmed");

    const wh = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'WH'`);
    await client.query(
      `SELECT post_opening_balance($1::bigint, $2::bigint, 4, 'opening:tracking:9191', 'EXAMPLE: tracking test', timestamptz '2026-11-01 09:00:00+05', $3::bigint)`,
      [skuId, wh.rows[0]?.id, await actor()],
    );
    const retry = leopardFetch({
      MX7591000106: {
        track_number: "MX7591000106",
        "Tracking Detail": [{ Status: "Picked Up", Activity_Date: "2026-11-12", Activity_Time: "18:10:00" }],
      },
    });
    const second = await run(retry.fetchImpl, {
      LEOPARDS_EX_106_API_KEY: "fixture-key",
      LEOPARDS_EX_106_API_PASSWORD: "fixture-password",
    });
    assert.equal(second.eventsDuplicate, 1);
    const moved = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(moved.rows[0]?.status, "picked_up");
    assert.equal((await orderState(orderOn))?.status, "dispatched");
    const posted = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE source_key LIKE 'order_line:%:dispatch' AND sku_id = $1::bigint`,
      [skuId],
    );
    assert.equal(posted.rows[0]?.n, 1);
  });

  it("tracks a Sonic-labelled parcel through the Trax adapter and leaves Trax tracking unchanged", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("trax", "EX-TRACK-SONIC", "TRAX_EX_SONIC");
    const sonicCourier = await courier("sonic");
    const sonicOrder = await confirmedOrder("#919201", "03009192001");
    const traxOrder = await confirmedOrder("#919202", "03009192002");
    const user = await actor();
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, qty, sku_text_raw) VALUES ($1::bigint, 1, 1, 'EXAMPLE: tracking line')`,
      [sonicOrder],
    );
    const sonicShipment = await client.query<{ id: string }>(
      `
      SELECT book_shipment(
        ARRAY[$1::bigint], 'courier'::delivery_method, $2::bigint, $3::bigint, '150000919201', false, NULL, $4::bigint
      )::text AS id
      `,
      [sonicOrder, sonicCourier, accountId, user],
    );
    const traxShipment = await book(traxOrder, accountId, "150000919202");
    const labelled = await client.query<{ code: string }>(
      `SELECT c.code FROM shipments AS s JOIN couriers AS c ON c.id = s.courier_id WHERE s.id = $1::bigint`,
      [sonicShipment.rows[0]?.id],
    );
    assert.equal(labelled.rows[0]?.code, "sonic");

    const { fetchImpl, calls } = createFetch((call) => {
      assert.equal(new URL(call.url).host, "courier.test");
      const cn = new URL(call.url).searchParams.get("tracking_number") ?? "";
      return {
        status: 200,
        body: JSON.stringify({
          status: 0,
          details: {
            tracking_number: cn,
            tracking_history: [{ status: "Shipment - Booked", date_time: "2026-11-12 10:00:00", location: "Lahore" }],
          },
        }),
      };
    });
    const summary = await run(fetchImpl, {
      TRAX_TRACK_URL: "https://courier.test/trax/shipment/track",
      TRAX_EX_SONIC_API_KEY: "fixture-trax-key",
    });
    assert.equal(summary.accountsSkipped, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls.every((call) => call.headers.authorization === "fixture-trax-key"), true);
    const events = await client.query<{ cn: string; raw: string }>(
      `
      SELECT s.cn, e.courier_status_raw AS raw
      FROM shipment_tracking_events AS e
      JOIN shipments AS s ON s.id = e.shipment_id
      WHERE s.id IN ($1::bigint, $2::bigint)
      ORDER BY s.cn
      `,
      [sonicShipment.rows[0]?.id, traxShipment],
    );
    assert.deepEqual(events.rows, [
      { cn: "150000919201", raw: "Shipment - Booked" },
      { cn: "150000919202", raw: "Shipment - Booked" },
    ]);
    const switches = await client.query<{ api_enabled: boolean; booking: boolean }>(
      `SELECT api_enabled, booking_api_enabled AS booking FROM courier_accounts WHERE account_no = '002272'`,
    );
    assert.equal(switches.rows[0]?.api_enabled, false);
    assert.equal(switches.rows[0]?.booking, false);
  });

  it("stamps P&L and delivered history with the courier event time, not the sync clock", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-112", "LEOPARDS_EX_112");
    const orderId = await confirmedOrder("#919112", "03009191012");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "MX7591000112");
    const { fetchImpl } = leopardFetch({
      MX7591000112: {
        track_number: "MX7591000112",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-12-24", Activity_Time: "18:00:00" },
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00", Location: "Karachi" },
        ],
      },
    });
    const before = Date.now();
    await run(fetchImpl, {
      LEOPARDS_EX_112_API_KEY: "fixture-key",
      LEOPARDS_EX_112_API_PASSWORD: "fixture-password",
    });
    const pickupAt = parsePktTimestamp("2026-12-24 18:00:00");
    const deliveredAt = parsePktTimestamp("2026-12-26 16:00:00");
    assert.ok(pickupAt);
    assert.ok(deliveredAt);

    const shipment = await client.query<{ delivered_at: Date }>(
      `SELECT delivered_at FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.delivered_at.toISOString(), deliveredAt.toISOString());

    const history = await client.query<{ to_status: string; at: Date }>(
      `
      SELECT to_status::text AS to_status, changed_at AS at
      FROM order_status_history
      WHERE order_id = $1::bigint AND from_status IS NOT NULL
      ORDER BY changed_at, id
      `,
      [orderId],
    );
    assert.equal(history.rows[0]?.to_status, "dispatched");
    assert.equal(history.rows[0]?.at.toISOString(), pickupAt.toISOString());
    assert.equal(history.rows[1]?.to_status, "delivered");
    assert.equal(history.rows[1]?.at.toISOString(), deliveredAt.toISOString());
    assert.ok((history.rows[1]?.at.getTime() ?? 0) > (history.rows[0]?.at.getTime() ?? 0));
    assert.ok((history.rows[1]?.at.getTime() ?? 0) < before);

    const pnl = await client.query<{ month: string; at: Date }>(
      `
      SELECT month::text AS month, changed_at AS at
      FROM pnl_order_events
      WHERE order_id = $1::bigint AND to_status = 'delivered'
      `,
      [orderId],
    );
    assert.equal(pnl.rows[0]?.month, "2026-12-01");
    assert.equal(pnl.rows[0]?.at.toISOString(), deliveredAt.toISOString());

    const unpaid = await client.query<{ delivered_at: Date }>(
      `SELECT delivered_at FROM settlements_delivered_not_paid WHERE shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(unpaid.rows[0]?.delivered_at.toISOString(), deliveredAt.toISOString());

    await silenceOtherAccounts();
    const postexId = await openAccount("postex", "EX-TRACK-113", "POSTEX_EX_113");
    const postexOrder = await confirmedOrder("#919113", "03009191013");
    await stampHistory(postexOrder, "2026-11-12 10:00:00+05");
    const postexShipment = await book(postexOrder, postexId, "21623000000913");
    const postex = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: [
          {
            trackingNumber: "21623000000913",
            trackingResponse: {
              trackingNumber: "21623000000913",
              transactionStatusHistory: [
                { transactionStatusMessage: "Picked Up", updatedAt: "2026-12-30T11:00:00" },
                { transactionStatusMessage: "Delivered", updatedAt: "2026-12-31T16:20:00.000+0500" },
              ],
            },
          },
        ],
      }),
    }));
    await run(postex.fetchImpl, { POSTEX_EX_113_TOKEN: "fixture-postex-token" });
    const postexDelivered = parsePostexTimestamp("2026-12-31T16:20:00.000+0500");
    assert.ok(postexDelivered);
    const postexPnl = await client.query<{ month: string; at: Date }>(
      `
      SELECT month::text AS month, changed_at AS at
      FROM pnl_order_events
      WHERE order_id = $1::bigint AND to_status = 'delivered'
      `,
      [postexOrder],
    );
    assert.equal(postexPnl.rows[0]?.month, "2026-12-01");
    assert.equal(postexPnl.rows[0]?.at.toISOString(), postexDelivered.toISOString());
    const postexShip = await client.query<{ delivered_at: Date }>(
      `SELECT delivered_at FROM shipments WHERE id = $1::bigint`,
      [postexShipment],
    );
    assert.equal(postexShip.rows[0]?.delivered_at.toISOString(), postexDelivered.toISOString());
  });

  it("backfills courier history that was stamped with the sync clock", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-114", "LEOPARDS_EX_114");
    const orderId = await confirmedOrder("#919114", "03009191014");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    await book(orderId, accountId, "MX7591000114");
    const { fetchImpl } = leopardFetch({
      MX7591000114: {
        track_number: "MX7591000114",
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-12-24", Activity_Time: "18:00:00" },
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00" },
        ],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_114_API_KEY: "fixture-key",
      LEOPARDS_EX_114_API_PASSWORD: "fixture-password",
    });

    await client.query(`SELECT set_config('selection.tracking_date_repair', '1', true)`);
    await client.query(
      `
      UPDATE order_status_history
      SET changed_at = timestamptz '2027-01-02 09:00:00+05'
      WHERE order_id = $1::bigint AND change_source = 'courier' AND to_status = 'dispatched'
      `,
      [orderId],
    );
    await client.query(
      `
      UPDATE order_status_history
      SET changed_at = timestamptz '2027-01-02 09:00:01+05'
      WHERE order_id = $1::bigint AND change_source = 'courier' AND to_status = 'delivered'
      `,
      [orderId],
    );
    await client.query(`SELECT set_config('selection.tracking_date_repair', '', true)`);

    const before = await client.query<{ month: string }>(
      `SELECT month::text AS month FROM pnl_order_events WHERE order_id = $1::bigint AND to_status = 'delivered'`,
      [orderId],
    );
    assert.equal(before.rows[0]?.month, "2026-12-01");

    await client.query(`SELECT repair_courier_tracking_history_dates()`);

    const deliveredAt = parsePktTimestamp("2026-12-26 16:00:00");
    const pickupAt = parsePktTimestamp("2026-12-24 18:00:00");
    assert.ok(deliveredAt);
    assert.ok(pickupAt);
    const history = await client.query<{ to_status: string; at: Date }>(
      `
      SELECT to_status::text AS to_status, changed_at AS at
      FROM order_status_history
      WHERE order_id = $1::bigint AND change_source = 'courier'
      ORDER BY id
      `,
      [orderId],
    );
    assert.equal(history.rows[0]?.at.toISOString(), pickupAt.toISOString());
    assert.equal(history.rows[1]?.at.toISOString(), deliveredAt.toISOString());
    const after = await client.query<{ month: string }>(
      `SELECT month::text AS month FROM pnl_order_events WHERE order_id = $1::bigint AND to_status = 'delivered'`,
      [orderId],
    );
    assert.equal(after.rows[0]?.month, "2026-12-01");
  });

  it("counts a 26 Dec courier delivery in December even when import history is stamped 1 Jan", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-117", "LEOPARDS_EX_117");
    const orderId = await confirmedOrder("#919117", "03009191017");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "MX7591000117");
    await client.query(`SELECT set_config('selection.history_import', '1', true)`);
    await client.query(
      `
      INSERT INTO order_status_history (
        order_id, from_status, to_status, change_source, source_detail, changed_at
      ) VALUES (
        $1::bigint, 'confirmed', 'dispatched', 'import', 'EXAMPLE: sheet re-import',
        timestamptz '2027-01-01 08:00:00+05'
      )
      `,
      [orderId],
    );
    await client.query(`SELECT set_config('selection.history_import', '', true)`);
    assert.equal((await orderState(orderId))?.status, "dispatched");

    const { fetchImpl } = leopardFetch({
      MX7591000117: {
        track_number: "MX7591000117",
        "Tracking Detail": [
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00", Location: "Karachi" },
        ],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_117_API_KEY: "fixture-key",
      LEOPARDS_EX_117_API_PASSWORD: "fixture-password",
    });

    const deliveredAt = parsePktTimestamp("2026-12-26 16:00:00");
    assert.ok(deliveredAt);
    const history = await client.query<{ to_status: string; source: string; at: Date }>(
      `
      SELECT to_status::text AS to_status, change_source AS source, changed_at AS at
      FROM order_status_history
      WHERE order_id = $1::bigint AND from_status IS NOT NULL
      ORDER BY id
      `,
      [orderId],
    );
    assert.equal(history.rows[0]?.to_status, "dispatched");
    assert.equal(history.rows[0]?.source, "import");
    assert.equal(history.rows[0]?.at.toISOString(), "2027-01-01T03:00:00.000Z");
    assert.equal(history.rows[1]?.to_status, "delivered");
    assert.equal(history.rows[1]?.source, "courier");
    const latest = await client.query<{ to_status: string }>(
      `
      SELECT to_status::text AS to_status
      FROM order_status_history
      WHERE order_id = $1::bigint
      ORDER BY changed_at DESC, id DESC
      LIMIT 1
      `,
      [orderId],
    );
    assert.equal(latest.rows[0]?.to_status, "delivered");

    const pnl = await client.query<{ month: string; at: Date }>(
      `
      SELECT month::text AS month, changed_at AS at
      FROM pnl_order_events
      WHERE order_id = $1::bigint AND to_status = 'delivered'
      `,
      [orderId],
    );
    assert.equal(pnl.rows[0]?.month, "2026-12-01");
    assert.equal(pnl.rows[0]?.at.toISOString(), deliveredAt.toISOString());

    const unpaid = await client.query<{ delivered_at: Date; aging: string }>(
      `
      SELECT delivered_at, aging_from_date::text AS aging
      FROM settlements_delivered_not_paid
      WHERE shipment_id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(unpaid.rows[0]?.delivered_at.toISOString(), deliveredAt.toISOString());
    assert.equal(unpaid.rows[0]?.aging, "2026-12-26");
    assert.equal((await orderState(orderId))?.status, "delivered");
  });

  it("delivers a confirmed booked parcel when Leopards reports Delivered, without a handover", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-115", "LEOPARDS_EX_115");
    const orderId = await confirmedOrder("#919115", "03009191015");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "MX7591000115");
    const before = await client.query<{ order_status: string; shipment_status: string }>(
      `
      SELECT o.status::text AS order_status, s.status::text AS shipment_status
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE o.id = $1::bigint
      `,
      [orderId],
    );
    assert.equal(before.rows[0]?.order_status, "confirmed");
    assert.equal(before.rows[0]?.shipment_status, "booked");
    const { fetchImpl } = leopardFetch({
      MX7591000115: {
        track_number: "MX7591000115",
        booked_packet_status: "Delivered",
        "Tracking Detail": [
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00", Location: "Karachi" },
        ],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_115_API_KEY: "fixture-key",
      LEOPARDS_EX_115_API_PASSWORD: "fixture-password",
    });
    const after = await client.query<{ order_status: string; shipment_status: string }>(
      `
      SELECT o.status::text AS order_status, s.status::text AS shipment_status
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE o.id = $1::bigint
      `,
      [orderId],
    );
    assert.equal(after.rows[0]?.order_status, "delivered");
    assert.equal(after.rows[0]?.shipment_status, "delivered");
    const deliveredAt = parsePktTimestamp("2026-12-26 16:00:00");
    assert.ok(deliveredAt);
    const pnl = await client.query<{ month: string }>(
      `SELECT month::text AS month FROM pnl_order_events WHERE order_id = $1::bigint AND to_status = 'delivered'`,
      [orderId],
    );
    assert.equal(pnl.rows[0]?.month, "2026-12-01");
    const ship = await client.query<{ delivered_at: Date }>(
      `SELECT delivered_at FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(ship.rows[0]?.delivered_at.toISOString(), deliveredAt.toISOString());
  });

  it("lets a Leopards Delivered scan win over a stale Assign to Courier summary", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-116", "LEOPARDS_EX_116");
    const orderId = await confirmedOrder("#919116", "03009191016");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "MX7591000116");
    const { fetchImpl } = leopardFetch({
      MX7591000116: {
        track_number: "MX7591000116",
        booked_packet_status: "Assign to Courier",
        "Tracking Detail": [
          { Status: "Assign to Courier", Activity_Date: "2026-12-28", Activity_Time: "09:00:00" },
          { Status: "Delivered", Activity_Date: "2026-12-31", Activity_Time: "14:00:00", Location: "Lahore" },
        ],
      },
    });
    await run(fetchImpl, {
      LEOPARDS_EX_116_API_KEY: "fixture-key",
      LEOPARDS_EX_116_API_PASSWORD: "fixture-password",
    });
    const row = await client.query<{ order_status: string; shipment_status: string }>(
      `
      SELECT o.status::text AS order_status, s.status::text AS shipment_status
      FROM orders AS o
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    assert.equal(row.rows[0]?.shipment_status, "delivered");
    assert.equal(row.rows[0]?.order_status, "delivered");
    const events = await client.query<{ raw: string }>(
      `SELECT courier_status_raw AS raw FROM shipment_tracking_events WHERE shipment_id = $1::bigint ORDER BY event_at, id`,
      [shipmentId],
    );
    assert.deepEqual(
      events.rows.map((event) => event.raw),
      ["Assign to Courier", "Delivered"],
    );
  });

  it("maps M&P wordings and never treats Failed Delivered or a Return scan as delivered or returned", async () => {
    const mnp = await courier("mnp");
    const rows = await client.query<{ raw: string; mapped: string | null }>(
      `
      SELECT raw, map_courier_status($1::bigint, raw)::text AS mapped
      FROM unnest($2::text[]) AS raw
      `,
      [
        mnp,
        [
          "Booked",
          "In-transit",
          "Arrived at OPS Facility",
          "Reached at Destination",
          "Out-for-Delivery",
          "Unsuccessful Delivery Attempt",
          "Hold for Advice",
          "Re-Attempt Advice",
          "Failed Delivered",
          "Return – In Transit",
          "Return – Reached at Origin",
          "Return – Out For Delivery",
          "Return to Vendor/Return to Shipper",
          "Delivered",
          "Hub scan pending review",
        ],
      ],
    );
    assert.deepEqual(rows.rows, [
      { raw: "Booked", mapped: "booked" },
      { raw: "In-transit", mapped: "in_transit" },
      { raw: "Arrived at OPS Facility", mapped: "picked_up" },
      { raw: "Reached at Destination", mapped: "in_transit" },
      { raw: "Out-for-Delivery", mapped: "out_for_delivery" },
      { raw: "Unsuccessful Delivery Attempt", mapped: "out_for_delivery" },
      { raw: "Hold for Advice", mapped: "out_for_delivery" },
      { raw: "Re-Attempt Advice", mapped: "out_for_delivery" },
      { raw: "Failed Delivered", mapped: "out_for_delivery" },
      { raw: "Return – In Transit", mapped: "in_transit" },
      { raw: "Return – Reached at Origin", mapped: "in_transit" },
      { raw: "Return – Out For Delivery", mapped: "in_transit" },
      { raw: "Return to Vendor/Return to Shipper", mapped: "returned" },
      { raw: "Delivered", mapped: "delivered" },
      { raw: "Hub scan pending review", mapped: null },
    ]);

    await client.query(
      `
      INSERT INTO courier_status_map (
        courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
      )
      SELECT id, 'Failed Delivered', 'out_for_delivery', 'exact', true, 'idempotent fixture'
      FROM couriers WHERE code = 'mnp'
      ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING
      `,
    );
    const again = await client.query<{ mapped: string | null }>(
      `SELECT map_courier_status($1::bigint, 'Failed Delivered')::text AS mapped`,
      [mnp],
    );
    assert.equal(again.rows[0]?.mapped, "out_for_delivery");
  });

  it("tracks M&P with bulk credentials and puts a 12/26 delivery in December", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("mnp", "EX-TRACK-214", MNP_CREDENTIAL_REF);
    const orderId = await confirmedOrder("#919214", "03009192114");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "564152610002496");
    const { fetchImpl, calls } = createFetch((call) => {
      assert.equal(call.method, "POST");
      assert.match(call.url, /Bulk_Consignment_Tracking_New/);
      assert.match(call.body ?? "", /"AccountNo":"EX-TRACK-214"/);
      assert.match(call.body ?? "", /564152610002496/);
      return {
        status: 200,
        body: JSON.stringify([
          {
            isSuccess: "true",
            message: "Consignment Number Valid",
            orderReferenceIdList: ["Succesfull"],
            tracking_Details: [
              {
                ConsignmentNumber: "564152610002496",
                BookingDate: "19 Dec 2026",
                PaymentID: null,
                AmountPaid: "0",
                CNTrackingDetail: [
                  {
                    TrackingTagID: "10",
                    TransactionTime: "12/26/2026 16:00:00",
                    Location: "RAWALPINDI",
                    TrackingStatus: "Delivered",
                    TrackingNarration: "delivered",
                    Event: null,
                  },
                  {
                    TrackingTagID: "6",
                    TransactionTime: "12/26/2026 10:27:11",
                    Location: "RAWALPINDI",
                    TrackingStatus: "Out-for-Delivery",
                    TrackingNarration: "scheduled",
                    Event: null,
                  },
                  {
                    TrackingTagID: "4",
                    TransactionTime: "12/19/2026 21:27:54",
                    Location: "MULTAN",
                    TrackingStatus: "In-transit",
                    TrackingNarration: "on its way",
                    Event: null,
                  },
                  {
                    TrackingTagID: "1",
                    TransactionTime: "12/19/2026 13:30:50",
                    Location: "MULTAN",
                    TrackingStatus: "Booked",
                    TrackingNarration: "placed",
                    Event: null,
                  },
                ],
              },
            ],
          },
        ]),
      };
    });
    const summary = await run(fetchImpl, {
      MNP_TRACK_URL: "https://courier.test/mnp/Tracking/Bulk_Consignment_Tracking_New",
      MNP_USERNAME: "fixture-mnp-user",
      MNP_PASSWORD: "fixture-mnp-password",
    });
    assert.equal(calls.length, 1);
    assert.equal(summary.accountsSkipped, 0);
    assert.equal(summary.eventsInserted > 0, true);
    const deliveredAt = parseMnpTimestamp("12/26/2026 16:00:00");
    assert.ok(deliveredAt);
    const shipment = await client.query<{ status: string; delivered_at: Date }>(
      `SELECT status::text AS status, delivered_at FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "delivered");
    assert.equal(shipment.rows[0]?.delivered_at.toISOString(), deliveredAt.toISOString());
    assert.equal((await orderState(orderId))?.status, "delivered");
    const pnl = await client.query<{ month: string }>(
      `SELECT month::text AS month FROM pnl_order_events WHERE order_id = $1::bigint AND to_status = 'delivered'`,
      [orderId],
    );
    assert.equal(pnl.rows[0]?.month, "2026-12-01");
  });

  it("does not mark an M&P parcel delivered on Failed Delivered or returned on a Return scan", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("mnp", "EX-TRACK-215", MNP_CREDENTIAL_REF);
    const failOrder = await confirmedOrder("#919215", "03009192115");
    const returnOrder = await confirmedOrder("#919216", "03009192116");
    const failShipment = await book(failOrder, accountId, "564152610002498");
    const returnShipment = await book(returnOrder, accountId, "564152610002497");
    const payloads: Record<string, unknown> = {
      "564152610002498": [
        {
          isSuccess: "true",
          message: "Consignment Number Valid",
          tracking_Details: [
            {
              ConsignmentNumber: "564152610002498",
              CNTrackingDetail: [
                { TrackingTagID: "16", TransactionTime: "12/31/2026 17:09:46", Location: "RAWALPINDI", TrackingStatus: "Failed Delivered" },
                { TrackingTagID: "7", TransactionTime: "12/29/2026 19:39:04", Location: "RAWALPINDI", TrackingStatus: "Unsuccessful Delivery Attempt" },
                { TrackingTagID: "6", TransactionTime: "12/29/2026 09:53:38", Location: "RAWALPINDI", TrackingStatus: "Out-for-Delivery" },
                { TrackingTagID: "4", TransactionTime: "12/19/2026 21:27:54", Location: "MULTAN", TrackingStatus: "In-transit" },
                { TrackingTagID: "1", TransactionTime: "12/19/2026 13:30:52", Location: "MULTAN", TrackingStatus: "Booked" },
              ],
            },
          ],
        },
      ],
      "564152610002497": [
        {
          isSuccess: "true",
          message: "Consignment Number Valid",
          tracking_Details: [
            {
              ConsignmentNumber: "564152610002497",
              CNTrackingDetail: [
                { TrackingTagID: "12", TransactionTime: "12/27/2026 07:24:40", Location: "MULTAN", TrackingStatus: "Return – Reached at Origin" },
                { TrackingTagID: "11", TransactionTime: "12/26/2026 22:11:10", Location: "LAHORE", TrackingStatus: "Return – In Transit" },
                { TrackingTagID: "16", TransactionTime: "12/26/2026 12:53:24", Location: "RAIWIND", TrackingStatus: "Failed Delivered" },
                { TrackingTagID: "6", TransactionTime: "12/26/2026 12:49:59", Location: "RAIWIND", TrackingStatus: "Out-for-Delivery" },
                { TrackingTagID: "4", TransactionTime: "12/23/2026 09:37:42", Location: "RAIWIND", TrackingStatus: "In-transit" },
                { TrackingTagID: "1", TransactionTime: "12/19/2026 13:30:51", Location: "MULTAN", TrackingStatus: "Booked" },
              ],
            },
          ],
        },
      ],
    };
    const first = createFetch((call) => {
      assert.equal(call.method, "POST");
      const body = JSON.parse(call.body ?? "{}") as { AccountNo?: string; Consignments?: string[] };
      assert.equal(body.AccountNo, "EX-TRACK-215");
      const details = (body.Consignments ?? []).flatMap((cn) => {
        const payload = payloads[cn];
        if (!Array.isArray(payload)) return [];
        const row = payload[0] as { tracking_Details?: unknown[] };
        return row.tracking_Details ?? [];
      });
      return {
        status: 200,
        body: JSON.stringify([{ isSuccess: "true", message: "Consignment Number Valid", tracking_Details: details }]),
      };
    });
    await run(first.fetchImpl, {
      MNP_TRACK_URL: "https://courier.test/mnp/Tracking/Bulk_Consignment_Tracking_New",
      MNP_USERNAME: "fixture-mnp-user",
      MNP_PASSWORD: "fixture-mnp-password",
    });
    const mid = await client.query<{ id: string; status: string }>(
      `SELECT id::text AS id, status::text AS status FROM shipments WHERE id IN ($1::bigint, $2::bigint)`,
      [failShipment, returnShipment],
    );
    assert.equal(mid.rows.find((row) => row.id === failShipment)?.status, "out_for_delivery");
    assert.equal(mid.rows.find((row) => row.id === returnShipment)?.status, "out_for_delivery");
    assert.equal((await orderState(failOrder))?.status, "dispatched");
    assert.equal((await orderState(returnOrder))?.flagged, false);

    const finished = createFetch((call) => {
      assert.equal(call.method, "POST");
      const body = JSON.parse(call.body ?? "{}") as { Consignments?: string[] };
      const details = (body.Consignments ?? []).flatMap((cn) => {
        if (cn === "564152610002497") {
          return [
            {
              ConsignmentNumber: "564152610002497",
              CNTrackingDetail: [
                {
                  TrackingTagID: "15",
                  TransactionTime: "12/29/2026 12:08:02",
                  Location: "MULTAN",
                  TrackingStatus: "Return to Vendor/Return to Shipper",
                },
              ],
            },
          ];
        }
        const payload = payloads[cn];
        if (!Array.isArray(payload)) return [];
        const row = payload[0] as { tracking_Details?: unknown[] };
        return row.tracking_Details ?? [];
      });
      return {
        status: 200,
        body: JSON.stringify([{ isSuccess: "true", message: "Consignment Number Valid", tracking_Details: details }]),
      };
    });
    await run(finished.fetchImpl, {
      MNP_TRACK_URL: "https://courier.test/mnp/Tracking/Bulk_Consignment_Tracking_New",
      MNP_USERNAME: "fixture-mnp-user",
      MNP_PASSWORD: "fixture-mnp-password",
    });
    const after = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [returnShipment],
    );
    assert.equal(after.rows[0]?.status, "returned");
    assert.equal((await orderState(returnOrder))?.status, "dispatched");
    assert.equal((await orderState(returnOrder))?.flagged, true);
    const stillOpen = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [failShipment],
    );
    assert.equal(stillOpen.rows[0]?.status, "out_for_delivery");
  });

  it("writes a tracking batch in a bounded number of database round-trips", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-220", "LEOPARDS_EX_220");
    const payloads: Record<string, unknown> = {};
    for (let index = 0; index < 8; index += 1) {
      const cn = `MX759100022${index}`;
      const orderId = await confirmedOrder(`#91922${index}`, `0300919220${index}`);
      await book(orderId, accountId, cn);
      payloads[cn] = {
        track_number: cn,
        "Tracking Detail": [
          { Status: "Picked Up", Activity_Date: "2026-12-20", Activity_Time: "10:00:00" },
          { Status: "In Transit", Activity_Date: "2026-12-21", Activity_Time: "11:00:00" },
          { Status: "Arrived at Station Lahore", Activity_Date: "2026-12-22", Activity_Time: "12:00:00" },
          { Status: "Out for Delivery", Activity_Date: "2026-12-23", Activity_Time: "09:00:00" },
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00", Location: "Lahore" },
        ],
      };
    }
    const { fetchImpl } = createFetch((call) => {
      const body = call.body ?? "";
      const packets = Object.keys(payloads)
        .filter((cn) => body.includes(cn))
        .map((cn) => payloads[cn]);
      return { status: 200, body: JSON.stringify({ status: 1, error: 0, packet_list: packets }) };
    });
    let queries = 0;
    const original = client.query.bind(client);
    client.query = ((sql: string, params?: unknown[]) => {
      queries += 1;
      return original(sql, params);
    }) as typeof client.query;
    try {
      const summary = await run(fetchImpl, {
        LEOPARDS_EX_220_API_KEY: "fixture-key",
        LEOPARDS_EX_220_API_PASSWORD: "fixture-password",
      });
      assert.equal(summary.eventsInserted, 40);
    } finally {
      client.query = original;
    }
    assert.ok(queries < 30, `tracking sync used ${queries} database round-trips`);
  });

  it("saves finished courier batches when the time limit stops the rest", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-221", "LEOPARDS_EX_221");
    const payloads: Record<string, unknown> = {};
    const shipmentIds: string[] = [];
    for (let index = 0; index < 11; index += 1) {
      const cn = `MX759100023${String(index).padStart(2, "0")}`;
      const orderId = await confirmedOrder(`#91923${index}`, `030091923${String(index).padStart(2, "0")}`);
      shipmentIds.push(await book(orderId, accountId, cn));
      payloads[cn] = {
        track_number: cn,
        "Tracking Detail": [{ Status: "Picked Up", Activity_Date: "2026-12-20", Activity_Time: "10:00:00" }],
      };
    }
    const { fetchImpl, calls } = createFetch((call) => {
      const body = call.body ?? "";
      const packets = Object.keys(payloads)
        .filter((cn) => body.includes(cn))
        .map((cn) => payloads[cn]);
      return { status: 200, body: JSON.stringify({ status: 1, error: 0, packet_list: packets }) };
    });
    const summary = await syncCourierTracking(client, {
      fetch: async (input, init) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return fetchImpl(input, init);
      },
      trigger: "app",
      isolate: false,
      env: testEnv({
        LEOPARDS_TRACK_URL: "https://courier.test/leopards/trackBookedPacket/format/json/",
        LEOPARDS_EX_221_API_KEY: "fixture-key",
        LEOPARDS_EX_221_API_PASSWORD: "fixture-password",
      }),
      sleep: async () => {},
      gapMs: 0,
      backoffMs: 1,
      timeoutMs: 1000,
      deadlineMs: 25,
    });
    assert.equal(calls.length, 1);
    assert.equal(summary.status, "partial");
    assert.match(summary.errorSummary ?? "", /time limit/);
    const saved = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM shipment_tracking_events WHERE shipment_id = ANY ($1::bigint[])`,
      [shipmentIds],
    );
    assert.equal(saved.rows[0]?.n, 10);
  });

  it("lists a delivered courier scan that could not move a confirmed order", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("leopards", "EX-TRACK-222", "LEOPARDS_EX_222");
    const orderId = await confirmedOrder("#919222", "03009192222");
    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, name, notes) VALUES ('SEL-9192B', 'EXAMPLE tracking suit', 'EXAMPLE: tracking test') RETURNING id::text AS id`,
    );
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code, notes) VALUES ($1::bigint, 'SEL-9192B', 'EXAMPLE: tracking test') RETURNING id::text AS id`,
      [product.rows[0]?.id],
    );
    const skuId = sku.rows[0]?.id;
    assert.ok(skuId);
    const shipmentId = await book(orderId, accountId, "MX7591000222", skuId);
    const { fetchImpl } = leopardFetch({
      MX7591000222: {
        track_number: "MX7591000222",
        "Tracking Detail": [
          { Status: "Delivered", Activity_Date: "2026-12-26", Activity_Time: "16:00:00", Location: "Karachi" },
        ],
      },
    });
    const summary = await run(fetchImpl, {
      LEOPARDS_EX_222_API_KEY: "fixture-key",
      LEOPARDS_EX_222_API_PASSWORD: "fixture-password",
    });
    assert.match(summary.errorSummary ?? "", /MX7591000222/);
    assert.match(summary.errorSummary ?? "", /still Confirmed|still booked|Stock would go below 0/);
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "booked");
    assert.equal((await orderState(orderId))?.status, "confirmed");
    const review = await client.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM courier_tracking_apply_reviews WHERE shipment_id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(review.rows[0]?.status, "open");
    assert.match(review.rows[0]?.reason ?? "", /Delivered/);
  });

  it("maps PostEx guide codes and live scan messages", async () => {
    const postex = await courier("postex");
    const rows = await client.query<{ raw: string; mapped: string | null }>(
      `
      SELECT raw, map_courier_status($1::bigint, raw)::text AS mapped
      FROM unnest($2::text[]) AS raw
      `,
      [
        postex,
        [
          "0001",
          "0005",
          "0006",
          "0002",
          "0007",
          "At ASA HUB Warehouse",
          "Departed to PostEx. Warehouse",
          "Received at MUL Warehouse",
          "Departed to LAHORE",
          "En-Route to Lahore warehouse",
          "Out For Return",
          "Attempt Made: Consignee not available",
          "Unbooked",
          "Un-Assigned By Me",
          "Returned at Merchant Warehouse",
          "Arrived at Transit Hub Lahore",
          "Waiting for Delivery",
          "Enroute for Delivery",
          "Return in Transit to Merchant",
        ],
      ],
    );
    assert.deepEqual(rows.rows, [
      { raw: "0001", mapped: "booked" },
      { raw: "0005", mapped: "delivered" },
      { raw: "0006", mapped: "returned" },
      { raw: "0002", mapped: null },
      { raw: "0007", mapped: "returned" },
      { raw: "At ASA HUB Warehouse", mapped: "booked" },
      { raw: "Departed to PostEx. Warehouse", mapped: "picked_up" },
      { raw: "Received at MUL Warehouse", mapped: "in_transit" },
      { raw: "Departed to LAHORE", mapped: "in_transit" },
      { raw: "En-Route to Lahore warehouse", mapped: "in_transit" },
      { raw: "Out For Return", mapped: "in_transit" },
      { raw: "Attempt Made: Consignee not available", mapped: "out_for_delivery" },
      { raw: "Unbooked", mapped: null },
      { raw: "Un-Assigned By Me", mapped: null },
      { raw: "Returned at Merchant Warehouse", mapped: "returned" },
      { raw: "Arrived at Transit Hub Lahore", mapped: "in_transit" },
      { raw: "Waiting for Delivery", mapped: "in_transit" },
      { raw: "Enroute for Delivery", mapped: "out_for_delivery" },
      { raw: "Return in Transit to Merchant", mapped: "in_transit" },
    ]);
  });

  it("returns PostEx parcels whose last scan is Returned at Merchant Warehouse", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-240", "POSTEX_EX_240");
    const firstOrder = await confirmedOrder("#919240", "03009192400");
    const secondOrder = await confirmedOrder("#919241", "03009192401");
    const firstShipment = await book(firstOrder, accountId, "27623000000083");
    const secondShipment = await book(secondOrder, accountId, "27623000000145");
    const { fetchImpl } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: [
          {
            trackingNumber: "27623000000083",
            trackingResponse: {
              trackingNumber: "27623000000083",
              transactionStatus: "Returned",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "At ASA HUB Warehouse",
                  transactionStatusMessageCode: "0001",
                  updatedAt: "2026-11-10T11:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Departed to PostEx. Warehouse",
                  transactionStatusMessageCode: "0031",
                  updatedAt: "2026-11-11T12:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Returned at Merchant Warehouse",
                  transactionStatusMessageCode: "0006",
                  updatedAt: "2026-11-21T16:40:00.000+0500",
                },
              ],
            },
          },
          {
            trackingNumber: "27623000000145",
            trackingResponse: {
              trackingNumber: "27623000000145",
              transactionStatus: "Returned",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "Departed to PostEx. Warehouse",
                  transactionStatusMessageCode: "0031",
                  updatedAt: "2026-12-10T12:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Return in Transit to Merchant",
                  transactionStatusMessageCode: "0032",
                  updatedAt: "2026-12-18T09:15:00.000+0500",
                },
                {
                  transactionStatusMessage: "Returned at Merchant Warehouse",
                  transactionStatusMessageCode: "0006",
                  updatedAt: "2026-12-22T18:05:00.000+0500",
                },
              ],
            },
          },
        ],
      }),
    }));
    await run(fetchImpl, { POSTEX_EX_240_TOKEN: "fixture-postex-token" });
    const rows = await client.query<{ cn: string; status: string; returned_at: Date }>(
      `
      SELECT cn, status::text AS status, returned_at
      FROM shipments
      WHERE id = ANY ($1::bigint[])
      ORDER BY cn
      `,
      [[firstShipment, secondShipment]],
    );
    assert.equal(rows.rows[0]?.status, "returned");
    assert.equal(rows.rows[0]?.returned_at.toISOString(), parsePostexTimestamp("2026-11-21T16:40:00.000+0500")?.toISOString());
    assert.equal(rows.rows[1]?.status, "returned");
    assert.equal(rows.rows[1]?.returned_at.toISOString(), parsePostexTimestamp("2026-12-22T18:05:00.000+0500")?.toISOString());
    assert.equal((await orderState(firstOrder))?.flagged, true);
    assert.equal((await orderState(secondOrder))?.flagged, true);
  });

  it("falls back to a PostEx status code when the scan wording is unmapped", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-241", "POSTEX_EX_241");
    const orderId = await confirmedOrder("#919242", "03009192402");
    const shipmentId = await book(orderId, accountId, "27623000000241");
    const { fetchImpl } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: [
          {
            trackingNumber: "27623000000241",
            trackingResponse: {
              trackingNumber: "27623000000241",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "Departed to PostEx. Warehouse",
                  transactionStatusMessageCode: "0031",
                  updatedAt: "2026-12-01T10:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Merchant warehouse receipt scan",
                  transactionStatusMessageCode: "0006",
                  updatedAt: "2026-12-04T15:00:00.000+0500",
                },
              ],
            },
          },
        ],
      }),
    }));
    await run(fetchImpl, { POSTEX_EX_241_TOKEN: "fixture-postex-token" });
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "returned");
  });

  it("leaves an Unbooked PostEx parcel unchanged when the only scan is the merchant warehouse", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-242", "POSTEX_EX_242");
    const orderId = await confirmedOrder("#919243", "03009192403");
    const shipmentId = await book(orderId, accountId, "22623000000242");
    const { fetchImpl } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: [
          {
            trackingNumber: "22623000000242",
            trackingResponse: {
              trackingNumber: "22623000000242",
              transactionStatus: "Unbooked",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "At ASA HUB Warehouse",
                  transactionStatusMessageCode: "0001",
                  updatedAt: "2026-12-16T16:43:49.000+0500",
                },
              ],
            },
          },
        ],
      }),
    }));
    await run(fetchImpl, { POSTEX_EX_242_TOKEN: "fixture-postex-token" });
    const shipment = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "booked");
    assert.equal((await orderState(orderId))?.status, "confirmed");
  });

  it("uses the last PostEx delivery scan when a failed attempt follows an earlier delivery", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-243", "POSTEX_EX_243");
    const orderId = await confirmedOrder("#919244", "03009192404");
    await stampHistory(orderId, "2026-11-12 10:00:00+05");
    const shipmentId = await book(orderId, accountId, "28623000000187");
    const { fetchImpl } = createFetch(() => ({
      status: 200,
      body: JSON.stringify({
        statusCode: "200",
        dist: [
          {
            trackingNumber: "28623000000187",
            trackingResponse: {
              trackingNumber: "28623000000187",
              transactionStatus: "Delivered",
              transactionStatusHistory: [
                {
                  transactionStatusMessage: "Departed to PostEx. Warehouse",
                  transactionStatusMessageCode: "0031",
                  updatedAt: "2026-12-28T11:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Delivered to Customer",
                  transactionStatusMessageCode: "0005",
                  updatedAt: "2026-12-30T16:20:00.000+0500",
                },
                {
                  transactionStatusMessage: "Attempt Made: Consignee not available",
                  transactionStatusMessageCode: "0013",
                  updatedAt: "2026-12-31T12:00:00.000+0500",
                },
                {
                  transactionStatusMessage: "Delivered to Customer",
                  transactionStatusMessageCode: "0005",
                  updatedAt: "2027-01-02T17:10:00.000+0500",
                },
              ],
            },
          },
        ],
      }),
    }));
    await run(fetchImpl, { POSTEX_EX_243_TOKEN: "fixture-postex-token" });
    const lastDelivery = parsePostexTimestamp("2027-01-02T17:10:00.000+0500");
    assert.ok(lastDelivery);
    const shipment = await client.query<{ status: string; delivered_at: Date }>(
      `SELECT status::text AS status, delivered_at FROM shipments WHERE id = $1::bigint`,
      [shipmentId],
    );
    assert.equal(shipment.rows[0]?.status, "delivered");
    assert.equal(shipment.rows[0]?.delivered_at.toISOString(), lastDelivery.toISOString());
    const pnl = await client.query<{ month: string; at: Date }>(
      `
      SELECT month::text AS month, changed_at AS at
      FROM pnl_order_events
      WHERE order_id = $1::bigint AND to_status = 'delivered'
      `,
      [orderId],
    );
    assert.equal(pnl.rows[0]?.month, "2027-01-01");
    assert.equal(pnl.rows[0]?.at.toISOString(), lastDelivery.toISOString());
  });

  it("does not fail a PostEx run when one CN has no tracking history", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-230", "POSTEX_EX_230");
    const liveOrder = await confirmedOrder("#919230", "03009192300");
    const openOrder = await confirmedOrder("#919231", "03009192301");
    await book(liveOrder, accountId, "26623000000158");
    await book(openOrder, accountId, "22623000000070");
    const { fetchImpl } = createFetch((call) => {
      if (call.url.includes("track-order/")) {
        return {
          status: 200,
          body: JSON.stringify({
            statusCode: "200",
            dist: { trackingNumber: "22623000000070", transactionStatus: "Unbooked", transactionStatusHistory: [] },
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          statusCode: "200",
          dist: [
            {
              trackingNumber: "26623000000158",
              trackingResponse: {
                trackingNumber: "26623000000158",
                transactionStatusHistory: [
                  {
                    transactionStatusMessage: "At ASA HUB Warehouse",
                    transactionStatusMessageCode: "0001",
                    updatedAt: "2026-12-16T16:43:49.000+0500",
                  },
                  {
                    transactionStatusMessage: "Delivered",
                    transactionStatusMessageCode: "0005",
                    updatedAt: "2026-12-31T16:20:00.000+0500",
                  },
                ],
              },
            },
            { trackingNumber: "22623000000070", message: "Unbooked", trackingResponse: null },
          ],
        }),
      };
    });
    const summary = await run(fetchImpl, {
      POSTEX_EX_230_TOKEN: "fixture-postex-token",
      POSTEX_TRACK_URL: "https://courier.test/postex/track-bulk-order",
      POSTEX_TRACK_ORDER_URL: "https://courier.test/postex/track-order",
    });
    assert.notEqual(summary.status, "failed");
    assert.match(summary.errorSummary ?? "", /22623000000070/);
    assert.match(summary.errorSummary ?? "", /no tracking history/);
    assert.equal((await orderState(liveOrder))?.status, "delivered");
    assert.equal((await orderState(openOrder))?.status, "confirmed");
  });

  it("does not call a courier when the credential variable is missing", async () => {
    await silenceOtherAccounts();
    const accountId = await openAccount("postex", "EX-TRACK-108", "POSTEX_EX_108");
    const orderId = await confirmedOrder("#919108", "03009191008");
    await book(orderId, accountId, "21623000000908");
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("courier fetch should not run");
    };
    const summary = await run(fetchImpl, {});
    assert.equal(called, false);
    assert.match(summary.errorSummary ?? "", /POSTEX_EX_108_TOKEN is not set/);
    assert.equal(summary.accountsSkipped, 1);
    assert.equal((await orderState(orderId))?.status, "confirmed");
  });
});
