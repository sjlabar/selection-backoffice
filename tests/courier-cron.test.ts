import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  courierCronSecretMatches,
  handleCourierTrackingCron,
  readCourierCronSecret,
} from "../src/lib/courier-cron";
import { COURIER_TRACKING_LOCK_KEY } from "../src/lib/courier-sync";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;
const SECRET = "fixture-courier-cron-secret";

function cronRequest(path: string, headers?: HeadersInit): Request {
  return new Request(`https://backoffice.test${path}`, { headers });
}

describe("courier tracking cron auth", () => {
  it("accepts the cron secret and rejects a wrong one", () => {
    assert.equal(courierCronSecretMatches(SECRET, SECRET), true);
    assert.equal(courierCronSecretMatches("wrong-secret-value", SECRET), false);
    assert.equal(courierCronSecretMatches(null, SECRET), false);
    assert.equal(courierCronSecretMatches(SECRET, undefined), false);
    assert.equal(courierCronSecretMatches(SECRET, "   "), false);
  });

  it("reads the secret from the header, Bearer, or query string", () => {
    assert.equal(
      readCourierCronSecret(cronRequest("/api/couriers/cron/tracking", { "X-Courier-Cron-Secret": SECRET })),
      SECRET,
    );
    assert.equal(
      readCourierCronSecret(cronRequest("/api/couriers/cron/tracking", { Authorization: `Bearer ${SECRET}` })),
      SECRET,
    );
    assert.equal(readCourierCronSecret(cronRequest(`/api/couriers/cron/tracking?secret=${SECRET}`)), SECRET);
    assert.equal(readCourierCronSecret(cronRequest("/api/couriers/cron/tracking")), null);
  });

  it("refuses to run when COURIER_CRON_SECRET is missing", async () => {
    let connected = false;
    const response = await handleCourierTrackingCron(cronRequest("/api/couriers/cron/tracking"), {
      env: {},
      connect: async () => {
        connected = true;
        throw new Error("must not connect");
      },
    });
    assert.equal(response.status, 503);
    assert.equal(connected, false);
    const body = (await response.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /COURIER_CRON_SECRET is not set/);
  });

  it("returns 401 without the secret and does not start a run", async () => {
    let connected = false;
    const missing = await handleCourierTrackingCron(cronRequest("/api/couriers/cron/tracking"), {
      env: { COURIER_CRON_SECRET: SECRET },
      connect: async () => {
        connected = true;
        throw new Error("must not connect");
      },
    });
    assert.equal(missing.status, 401);
    const wrong = await handleCourierTrackingCron(
      cronRequest("/api/couriers/cron/tracking", { "X-Courier-Cron-Secret": "nope" }),
      {
        env: { COURIER_CRON_SECRET: SECRET },
        connect: async () => {
          connected = true;
          throw new Error("must not connect");
        },
      },
    );
    assert.equal(wrong.status, 401);
    assert.equal(connected, false);
    assert.equal(await missing.text(), "Unauthorized\n");
  });
});

describe("courier tracking cron lock", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-courier-cron-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function connect() {
    return { client, release: () => {} };
  }

  it("returns 409 when a tracking sync is already running", async () => {
    const other = new Client({ connectionString: databaseUrl, application_name: "selection-courier-cron-lock" });
    await other.connect();
    try {
      const locked = await other.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock($1) AS locked`, [
        COURIER_TRACKING_LOCK_KEY,
      ]);
      assert.equal(locked.rows[0]?.locked, true);
      let fetched = false;
      const response = await handleCourierTrackingCron(
        cronRequest("/api/couriers/cron/tracking", { "X-Courier-Cron-Secret": SECRET }),
        {
          env: { COURIER_CRON_SECRET: SECRET },
          isolate: false,
          fetch: async () => {
            fetched = true;
            throw new Error("locked sync should not call a courier");
          },
          connect,
        },
      );
      assert.equal(response.status, 409);
      assert.equal(fetched, false);
      const body = (await response.json()) as { ok: boolean; busy: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.busy, true);
      assert.match(body.error, /already running/);
    } finally {
      await other.query(`SELECT pg_advisory_unlock($1)`, [COURIER_TRACKING_LOCK_KEY]);
      await other.end();
    }
  });

  it("runs with a valid secret and returns counts without secrets", async () => {
    await client.query(`UPDATE courier_accounts SET api_enabled = false`);
    const response = await handleCourierTrackingCron(
      cronRequest("/api/couriers/cron/tracking", { Authorization: `Bearer ${SECRET}` }),
      {
        env: {
          COURIER_CRON_SECRET: SECRET,
          LEOPARDS_203628_API_KEY: "should-not-appear",
          LEOPARDS_203628_API_PASSWORD: "should-not-appear",
        },
        isolate: false,
        fetch: async () => {
          throw new Error("no enabled account should call a courier");
        },
        connect,
      },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /should-not-appear/);
    assert.doesNotMatch(text, new RegExp(SECRET));
    const body = JSON.parse(text) as {
      ok: boolean;
      status: string;
      shipmentsConsidered: number;
      eventsInserted: number;
      httpCalls: number;
    };
    assert.equal(body.ok, true);
    assert.equal(body.status, "finished");
    assert.equal(body.shipmentsConsidered, 0);
    assert.equal(body.eventsInserted, 0);
    assert.equal(body.httpCalls, 0);
    const run = await client.query<{ trigger: string; status: string }>(
      `SELECT trigger, status FROM courier_tracking_sync_runs ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(run.rows[0]?.trigger, "cron");
    assert.equal(run.rows[0]?.status, "finished");
  });

  it("limits a run to one account query param", async () => {
    const response = await handleCourierTrackingCron(
      cronRequest("/api/couriers/cron/tracking?account=missing-account", {
        "X-Courier-Cron-Secret": SECRET,
      }),
      {
        env: { COURIER_CRON_SECRET: SECRET },
        isolate: false,
        connect,
      },
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /not an active tracking account/);
  });
});
