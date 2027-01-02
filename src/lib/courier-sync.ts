import { WAREHOUSE_ACTOR_EMAIL } from "@/lib/actors";
import { normalizeCn } from "@/lib/cn";
import { canonicalCourierCode } from "@/lib/courier-sheet";
import { readCourierTrackingCredentials } from "@/lib/couriers/credentials";
import { redactSecrets } from "@/lib/couriers/http";
import { trackingAdapter } from "@/lib/couriers/index";
import { trackingEventKey } from "@/lib/couriers/time";
import type { TrackContext, TrackShipmentResult } from "@/lib/couriers/types";
import { shipmentStatusLabel } from "@/lib/dispatch-format";

type Row = Record<string, unknown>;

export type SqlClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
};

export const SHIPMENT_STATUSES = [
  "booked",
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "returned",
  "cancelled",
  "lost",
] as const;

export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 500;
const DEFAULT_GAP_MS = 400;
const ERROR_CAP = 12;
const STALE_RUN_MINUTES = 5;
const TIME_LIMIT_MESSAGE = "The sync stopped at the time limit. The next run continues.";

// Session lock so a Hostinger cron call, the CLI, and a second cron tick cannot overlap.
export const COURIER_TRACKING_LOCK_KEY = 861234040;
// Hostinger stops a Node.js request after 120 seconds. Finish and release the lock before that.
// The write path checks this budget after every courier batch, not only before the next call.
export const COURIER_CRON_DEADLINE_MS = 90_000;

export type SyncCourierTrackingOptions = {
  fetch: typeof fetch;
  trigger: "cli" | "app" | "cron";
  isolate?: boolean;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  gapMs?: number;
  actorEmail?: string;
  account?: string;
  cns?: readonly string[];
  deadlineMs?: number;
};

export type CourierTrackingBusy = {
  busy: true;
  reason: string;
};

export function isCourierTrackingBusy(result: object): result is CourierTrackingBusy {
  return "busy" in result && (result as CourierTrackingBusy).busy === true;
}

export type SyncSummary = {
  runId: string;
  status: "finished" | "partial" | "failed";
  shipmentsConsidered: number;
  eventsInserted: number;
  eventsDuplicate: number;
  unknownStatuses: number;
  httpCalls: number;
  accountsSkipped: number;
  errorSummary: string | null;
};

type AccountRow = {
  id: string;
  account_no: string;
  api_credential_ref: string | null;
  courier_code: string;
  courier_name: string;
};

type ShipmentRow = { id: string; cn: string };

type AccountOutcome = {
  status: "finished" | "partial" | "failed" | "skipped";
  shipments: number;
  inserted: number;
  duplicate: number;
  unknown: number;
  httpCalls: number;
  errors: string[];
};

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  const step = Math.max(1, size);
  for (let index = 0; index < items.length; index += step) out.push(items.slice(index, index + step));
  return out;
}

function joinErrors(errors: readonly string[]): string | null {
  const unique = [...new Set(errors.map((line) => line.trim()).filter(Boolean))];
  if (unique.length === 0) return null;
  const shown = unique.slice(0, ERROR_CAP);
  if (unique.length > shown.length) shown.push(`${unique.length - shown.length} more.`);
  return shown.join("\n").slice(0, 2000);
}

async function withOptionalTx<T>(client: SqlClient, isolate: boolean, fn: () => Promise<T>): Promise<T> {
  if (!isolate) return fn();
  await client.query("BEGIN");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one to report.
    }
    throw error;
  }
}

async function actorId(client: SqlClient, email: string): Promise<string> {
  const result = await client.query(`SELECT id::text AS id FROM users WHERE email = $1`, [email]);
  const id = text(result.rows[0]?.id);
  if (!id) throw new Error(`Tracking sync needs the system user ${email}.`);
  return id;
}

async function loadAccounts(client: SqlClient, account?: string): Promise<AccountRow[]> {
  const filter = account?.trim() || null;
  const result = await client.query(
    `
    SELECT
      a.id::text AS id,
      a.account_no,
      a.api_credential_ref,
      c.code AS courier_code,
      c.name AS courier_name
    FROM courier_accounts AS a
    JOIN couriers AS c ON c.id = a.courier_id
    WHERE a.is_active AND a.api_enabled
      AND (
        $1::text IS NULL
        OR a.id::text = $1
        OR a.account_no = $1
      )
    ORDER BY c.code, a.account_no
    `,
    [filter],
  );
  return result.rows.map((row) => ({
    id: text(row.id),
    account_no: text(row.account_no),
    api_credential_ref: row.api_credential_ref == null ? null : text(row.api_credential_ref),
    courier_code: text(row.courier_code),
    courier_name: text(row.courier_name),
  }));
}

async function loadShipments(
  client: SqlClient,
  accountId: string,
  cns?: readonly string[],
): Promise<ShipmentRow[]> {
  const cnFilter = cns && cns.length > 0 ? [...cns] : null;
  const result = await client.query(
    `
    SELECT s.id::text AS id, s.cn
    FROM shipments AS s
    JOIN courier_accounts AS a ON a.id = $1::bigint
    WHERE s.delivery_method = 'courier'
      AND s.cn IS NOT NULL
      AND s.status IN ('booked', 'picked_up', 'in_transit', 'out_for_delivery')
      AND (
        s.courier_account_id = a.id
        OR (
          s.courier_account_id IS NULL
          AND canonical_courier_id(s.courier_id) = canonical_courier_id(a.courier_id)
        )
      )
      AND ($2::text[] IS NULL OR upper(s.cn) = ANY ($2::text[]))
    ORDER BY s.id
    `,
    [accountId, cnFilter],
  );
  return result.rows.map((row) => ({ id: text(row.id), cn: text(row.cn) }));
}

function applyErrorText(message: string): string {
  if (/stock would go below 0/i.test(message)) {
    return "Stock would go below 0, so the status was stored and not applied.";
  }
  if (/tracking cannot move an order/i.test(message)) {
    return "The order is not Confirmed, so the status was stored and not applied.";
  }
  return "The tracking status was stored and not applied.";
}

async function flagStuckFinalStatuses(
  client: SqlClient,
  shipmentIds: readonly string[],
): Promise<string[]> {
  if (shipmentIds.length === 0) return [];
  const stuck = await client.query(
    `
    SELECT
      s.id::text AS shipment_id,
      s.cn,
      s.status::text AS shipment_status,
      o.id::text AS order_id,
      o.status::text AS order_status,
      e.courier_status_raw
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
    JOIN LATERAL (
      SELECT courier_status_raw, mapped_status
      FROM shipment_tracking_events
      WHERE shipment_id = s.id
        AND source = 'api'
        AND mapped_status IN ('delivered', 'returned')
      ORDER BY event_at DESC, id DESC
      LIMIT 1
    ) AS e ON true
    WHERE s.id = ANY ($1::bigint[])
      AND (
        (e.mapped_status = 'delivered' AND (s.status IS DISTINCT FROM 'delivered' OR o.status = 'confirmed'))
        OR (e.mapped_status = 'returned' AND s.status IS DISTINCT FROM 'returned')
      )
    `,
    [shipmentIds],
  );

  const errors: string[] = [];
  const openIds: string[] = [];
  for (const row of stuck.rows) {
    const shipmentId = text(row.shipment_id);
    const cn = text(row.cn);
    const shipmentStatus = text(row.shipment_status);
    const orderStatus = text(row.order_status);
    const raw = text(row.courier_status_raw);
    const reason =
      orderStatus === "confirmed"
        ? `Courier reported ${raw}, but the order is still Confirmed and the parcel is ${shipmentStatus}.`
        : `Courier reported ${raw}, but the parcel is still ${shipmentStatus}.`;
    errors.push(`${cn}: ${reason}`);
    openIds.push(shipmentId);
    await client.query(
      `
      INSERT INTO courier_tracking_apply_reviews (
        shipment_id, order_id, cn, courier_status_raw, shipment_status, order_status, reason
      ) VALUES (
        $1::bigint, $2::bigint, $3, $4, $5::shipment_status, $6, $7
      )
      ON CONFLICT (shipment_id) WHERE status = 'open' DO UPDATE
      SET
        order_id = EXCLUDED.order_id,
        courier_status_raw = EXCLUDED.courier_status_raw,
        shipment_status = EXCLUDED.shipment_status,
        order_status = EXCLUDED.order_status,
        reason = EXCLUDED.reason,
        last_seen_at = now()
      `,
      [shipmentId, text(row.order_id) || null, cn, raw || null, shipmentStatus, orderStatus, reason],
    );
  }

  await client.query(
    `
    UPDATE courier_tracking_apply_reviews AS r
    SET status = 'resolved', resolved_at = now()
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    WHERE r.shipment_id = s.id
      AND r.status = 'open'
      AND s.id = ANY ($1::bigint[])
      AND NOT (s.id = ANY ($2::bigint[]))
      AND (
        s.status IN ('delivered', 'returned', 'cancelled', 'lost')
        OR o.status IN ('delivered', 'returned', 'cancelled')
      )
    `,
    [shipmentIds, openIds],
  );

  return errors;
}

async function writeShipments(
  client: SqlClient,
  shipments: readonly ShipmentRow[],
  results: readonly TrackShipmentResult[],
  actor: string,
  secrets: readonly string[],
): Promise<Pick<AccountOutcome, "inserted" | "duplicate" | "unknown" | "errors">> {
  const byCn = new Map(shipments.map((shipment) => [shipment.cn.toUpperCase(), shipment]));
  let inserted = 0;
  let duplicate = 0;
  let unknown = 0;
  const errors: string[] = [];
  const shipmentIds: string[] = [];
  const pending: {
    shipmentId: string;
    eventAt: string;
    raw: string;
    location: string | null;
    code: string | null;
    key: string;
  }[] = [];

  for (const result of results) {
    const cn = normalizeCn(result.cn);
    const shipment = cn ? byCn.get(cn) : undefined;
    if (!shipment) {
      errors.push("A tracking response named a CN that was not requested.");
      continue;
    }
    shipmentIds.push(shipment.id);
    if (result.error) errors.push(`${shipment.cn}: ${redactSecrets(result.error, secrets)}`);
    for (const event of result.events) {
      pending.push({
        shipmentId: shipment.id,
        eventAt: event.eventAt.toISOString(),
        raw: event.courierStatusRaw,
        location: event.location,
        code: event.statusCode ?? null,
        key: trackingEventKey(event.eventAt, event.courierStatusRaw, event.location),
      });
    }
  }

  const uniqueIds = [...new Set(shipmentIds)];
  const existing = new Set<string>();
  if (uniqueIds.length > 0) {
    const stored = await client.query(
      `
      SELECT shipment_id::text AS shipment_id, event_key
      FROM shipment_tracking_events
      WHERE shipment_id = ANY ($1::bigint[])
      `,
      [uniqueIds],
    );
    for (const row of stored.rows) existing.add(`${text(row.shipment_id)}\n${text(row.event_key)}`);
  }

  const fresh = pending.filter((event) => {
    const stamp = `${event.shipmentId}\n${event.key}`;
    if (existing.has(stamp)) {
      duplicate += 1;
      return false;
    }
    existing.add(stamp);
    return true;
  });

  if (fresh.length > 0) {
    const recorded = await client.query(
      `
      SELECT inserted, duplicate, unknown
      FROM record_api_tracking_events(
        $1::bigint[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::bigint, $7::text[]
      )
      `,
      [
        fresh.map((event) => event.shipmentId),
        fresh.map((event) => event.eventAt),
        fresh.map((event) => event.raw),
        fresh.map((event) => event.location),
        fresh.map((event) => event.key),
        actor,
        fresh.map((event) => event.code),
      ],
    );
    inserted += Number(recorded.rows[0]?.inserted ?? 0);
    duplicate += Number(recorded.rows[0]?.duplicate ?? 0);
    unknown += Number(recorded.rows[0]?.unknown ?? 0);
  }

  if (uniqueIds.length > 0) {
    const applied = await client.query(
      `
      SELECT shipment_id::text AS shipment_id, result, error
      FROM apply_tracking_status_many($1::bigint[], $2::bigint)
      `,
      [uniqueIds, actor],
    );
    const cnById = new Map(shipments.map((shipment) => [shipment.id, shipment.cn]));
    for (const row of applied.rows) {
      const cn = cnById.get(text(row.shipment_id)) ?? text(row.shipment_id);
      if (row.error) errors.push(`${cn}: ${applyErrorText(text(row.error))}`);
      else if (text(row.result) === "held") {
        errors.push(`${cn}: A tracking status was stored and did not move the shipment.`);
      }
    }
    errors.push(...(await flagStuckFinalStatuses(client, uniqueIds)));
    await client.query(`UPDATE shipments SET last_tracking_sync_at = now() WHERE id = ANY ($1::bigint[])`, [uniqueIds]);
  }

  return { inserted, duplicate, unknown, errors };
}

async function syncAccount(
  client: SqlClient,
  account: AccountRow,
  ctx: TrackContext,
  actor: string,
  isolate: boolean,
  cns: readonly string[] | undefined,
  timedOut: () => boolean,
): Promise<AccountOutcome> {
  const adapter = trackingAdapter(account.courier_code);
  if (!adapter) {
    return {
      status: "skipped",
      shipments: 0,
      inserted: 0,
      duplicate: 0,
      unknown: 0,
      httpCalls: 0,
      errors: [`${account.courier_name} has no tracking adapter.`],
    };
  }
  const ref = account.api_credential_ref ?? "";
  const creds = readCourierTrackingCredentials(canonicalCourierCode(account.courier_code), ref, ctx.env);
  if (!creds.ok) {
    const message =
      creds.missing.length > 0
        ? `${creds.missing.join(", ")} is not set.`
        : `${account.courier_name} ${account.account_no} has no credential prefix.`;
    return {
      status: "skipped",
      shipments: 0,
      inserted: 0,
      duplicate: 0,
      unknown: 0,
      httpCalls: 0,
      errors: [message],
    };
  }

  const shipments = await loadShipments(client, account.id, cns);
  if (shipments.length === 0) {
    return {
      status: "finished",
      shipments: 0,
      inserted: 0,
      duplicate: 0,
      unknown: 0,
      httpCalls: 0,
      errors: [],
    };
  }

  let httpCalls = 0;
  const countingFetch: typeof fetch = async (input, init) => {
    httpCalls += 1;
    return ctx.fetch(input, init);
  };
  const results: TrackShipmentResult[] = [];
  const errors: string[] = [];
  let inserted = 0;
  let duplicate = 0;
  let unknown = 0;
  let stoppedEarly = false;
  for (const group of chunk(shipments, adapter.batchSize)) {
    if (timedOut()) {
      stoppedEarly = true;
      errors.push(TIME_LIMIT_MESSAGE);
      break;
    }
    let batch: TrackShipmentResult[] = [];
    try {
      batch = await adapter.trackShipments(
        group.map((shipment) => shipment.cn),
        creds.secrets,
        { ...ctx, fetch: countingFetch, accountNo: account.account_no },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tracking request failed.";
      errors.push(redactSecrets(message, creds.secrets.secretValues));
      batch = group.map((shipment) => ({ cn: shipment.cn, events: [], error: "Tracking request failed." }));
    }
    results.push(...batch);
    const written = await withOptionalTx(client, isolate, () =>
      writeShipments(client, group, batch, actor, creds.secrets.secretValues),
    );
    inserted += written.inserted;
    duplicate += written.duplicate;
    unknown += written.unknown;
    errors.push(...written.errors);
    if (timedOut()) {
      stoppedEarly = true;
      errors.push(TIME_LIMIT_MESSAGE);
      break;
    }
  }

  const failedCalls = results.filter(
    (result) => result.error && !/no tracking history/i.test(result.error),
  ).length;
  let status: AccountOutcome["status"] = "finished";
  if (stoppedEarly) {
    status = results.length === 0 ? "failed" : "partial";
  } else if (errors.length > 0 && inserted === 0 && duplicate === 0 && failedCalls === results.length) {
    status = "failed";
  } else if (errors.length > 0) {
    status = "partial";
  }
  return {
    status,
    shipments: results.length,
    inserted,
    duplicate,
    unknown,
    httpCalls,
    errors,
  };
}

export async function syncCourierTracking(
  client: SqlClient,
  options: SyncCourierTrackingOptions,
): Promise<SyncSummary> {
  const isolate = options.isolate === true;
  const env = options.env ?? process.env;
  const ctx: TrackContext = {
    fetch: options.fetch,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAttempts: options.maxAttempts ?? DEFAULT_ATTEMPTS,
    backoffMs: options.backoffMs ?? DEFAULT_BACKOFF_MS,
    gapMs: options.gapMs ?? DEFAULT_GAP_MS,
    env,
    deadlineAt: null,
  };

  const deadlineAt =
    options.deadlineMs != null && options.deadlineMs > 0 ? Date.now() + options.deadlineMs : null;
  ctx.deadlineAt = deadlineAt;
  const timedOut = () => deadlineAt != null && Date.now() >= deadlineAt;
  const cnFilter = (options.cns ?? [])
    .map((cn) => normalizeCn(cn))
    .filter((cn): cn is string => cn != null);

  const actor = await actorId(client, options.actorEmail ?? WAREHOUSE_ACTOR_EMAIL);
  const runId = await withOptionalTx(client, isolate, async () => {
    if (isolate) {
      await client.query(
        `
        UPDATE courier_tracking_sync_runs
        SET
          status = 'failed',
          finished_at = now(),
          error_summary = coalesce(error_summary, 'The sync stopped before it finished.')
        WHERE status = 'running'
          AND started_at < now() - ($1::int * interval '1 minute')
        `,
        [STALE_RUN_MINUTES],
      );
    }
    const inserted = await client.query(
      `
      INSERT INTO courier_tracking_sync_runs (status, trigger)
      VALUES ('running', $1)
      RETURNING id::text AS id
      `,
      [options.trigger],
    );
    return text(inserted.rows[0]?.id);
  });

  const accounts = await loadAccounts(client, options.account);
  let shipmentsConsidered = 0;
  let eventsInserted = 0;
  let eventsDuplicate = 0;
  let unknownStatuses = 0;
  let httpCalls = 0;
  let accountsSkipped = 0;
  const errors: string[] = [];
  let finishedAccounts = 0;
  let failedAccounts = 0;

  for (const account of accounts) {
    if (timedOut()) {
      errors.push(TIME_LIMIT_MESSAGE);
      break;
    }
    let outcome: AccountOutcome;
    try {
      outcome = await syncAccount(
        client,
        account,
        ctx,
        actor,
        isolate,
        cnFilter.length > 0 ? cnFilter : undefined,
        timedOut,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tracking sync failed for this account.";
      outcome = {
        status: "failed",
        shipments: 0,
        inserted: 0,
        duplicate: 0,
        unknown: 0,
        httpCalls: 0,
        errors: [message.split("\n")[0]?.slice(0, 240) ?? "Tracking sync failed for this account."],
      };
    }
    shipmentsConsidered += outcome.shipments;
    eventsInserted += outcome.inserted;
    eventsDuplicate += outcome.duplicate;
    unknownStatuses += outcome.unknown;
    httpCalls += outcome.httpCalls;
    if (outcome.status === "skipped" || outcome.status === "failed") {
      accountsSkipped += outcome.status === "skipped" ? 1 : 0;
      failedAccounts += outcome.status === "failed" ? 1 : 0;
    }
    if (outcome.status === "finished" || outcome.status === "partial") finishedAccounts += 1;
    if (outcome.errors.length > 0) {
      errors.push(`${account.courier_name} ${account.account_no}: ${outcome.errors[0]}`);
    }
    const errorSummary = joinErrors(outcome.errors);
    await withOptionalTx(client, isolate, async () => {
      await client.query(
        `
        INSERT INTO courier_tracking_sync_accounts (
          run_id, courier_account_id, status, shipments_picked, events_inserted,
          events_duplicate, unknown_statuses, http_calls, error_summary, finished_at
        ) VALUES (
          $1::bigint, $2::bigint, $3, $4, $5, $6, $7, $8, $9, now()
        )
        `,
        [
          runId,
          account.id,
          outcome.status,
          outcome.shipments,
          outcome.inserted,
          outcome.duplicate,
          outcome.unknown,
          outcome.httpCalls,
          errorSummary,
        ],
      );
    });
  }

  let status: SyncSummary["status"] = "finished";
  if (accounts.length > 0 && finishedAccounts === 0 && (failedAccounts > 0 || accountsSkipped > 0)) {
    status = failedAccounts > 0 && accountsSkipped === 0 ? "failed" : "partial";
  } else if (errors.length > 0 || failedAccounts > 0 || accountsSkipped > 0) {
    status = "partial";
  }
  const errorSummary = joinErrors(errors);

  await withOptionalTx(client, isolate, async () => {
    await client.query(
      `
      UPDATE courier_tracking_sync_runs
      SET
        status = $2,
        finished_at = now(),
        shipments_considered = $3,
        events_inserted = $4,
        events_duplicate = $5,
        unknown_statuses = $6,
        http_calls = $7,
        accounts_skipped = $8,
        error_summary = $9
      WHERE id = $1::bigint
      `,
      [
        runId,
        status,
        shipmentsConsidered,
        eventsInserted,
        eventsDuplicate,
        unknownStatuses,
        httpCalls,
        accountsSkipped,
        errorSummary,
      ],
    );
  });

  return {
    runId,
    status,
    shipmentsConsidered,
    eventsInserted,
    eventsDuplicate,
    unknownStatuses,
    httpCalls,
    accountsSkipped,
    errorSummary,
  };
}

async function tryTrackingLock(client: SqlClient): Promise<boolean> {
  const result = await client.query(`SELECT pg_try_advisory_lock($1) AS locked`, [COURIER_TRACKING_LOCK_KEY]);
  return result.rows[0]?.locked === true;
}

async function unlockTracking(client: SqlClient): Promise<void> {
  await client.query(`SELECT pg_advisory_unlock($1)`, [COURIER_TRACKING_LOCK_KEY]);
}

async function failAbandonedRuns(client: SqlClient): Promise<void> {
  await client.query(
    `
    UPDATE courier_tracking_sync_runs
    SET
      status = 'failed',
      finished_at = now(),
      error_summary = coalesce(error_summary, 'The previous run did not finish.')
    WHERE status = 'running'
    `,
  );
}

// CLI and the Hostinger cron URL share this lock. A leftover running row is
// closed once the lock is free, so a killed request cannot stay locked.
export async function runLiveCourierTracking(
  client: SqlClient,
  options: SyncCourierTrackingOptions,
): Promise<SyncSummary | CourierTrackingBusy> {
  const locked = await tryTrackingLock(client);
  if (!locked) {
    return { busy: true, reason: "A courier tracking sync is already running." };
  }
  try {
    await failAbandonedRuns(client);
    return await syncCourierTracking(client, options);
  } finally {
    await unlockTracking(client);
  }
}

const REF_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

export async function setCourierApiEnabled(
  client: SqlClient,
  input: { accountId: string; enabled: boolean; credentialRef: string | null; actorId: string },
): Promise<void> {
  const current = await client.query(
    `
    SELECT api_enabled, api_credential_ref
    FROM courier_accounts
    WHERE id = $1::bigint
    FOR UPDATE
    `,
    [input.accountId],
  );
  const row = current.rows[0];
  if (!row) throw new Error("That courier account does not exist.");
  const existingRef = row.api_credential_ref == null ? "" : text(row.api_credential_ref);
  const typed = (input.credentialRef ?? "").trim();
  const nextRef = typed || existingRef;
  if (input.enabled && !nextRef) {
    throw new Error("Name the environment variable prefix before turning tracking on.");
  }
  if (nextRef && !REF_NAME.test(nextRef)) {
    throw new Error("The credential prefix is uppercase letters, digits, and underscores.");
  }
  await client.query(
    `
    UPDATE courier_accounts
    SET
      api_enabled = $2,
      api_credential_ref = NULLIF($3, '')
    WHERE id = $1::bigint
    `,
    [input.accountId, input.enabled, nextRef],
  );
  await client.query(
    `
    INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
    VALUES (
      'courier_accounts', $1::bigint, 'update', $2::jsonb, $3::jsonb, $4, $5::bigint
    )
    `,
    [
      input.accountId,
      JSON.stringify({ api_enabled: row.api_enabled === true, api_credential_ref: existingRef || null }),
      JSON.stringify({ api_enabled: input.enabled, api_credential_ref: nextRef || null }),
      input.enabled ? "Tracking API turned on." : "Tracking API turned off.",
      input.actorId,
    ],
  );
}

export function isShipmentStatus(value: string): value is ShipmentStatus {
  return (SHIPMENT_STATUSES as readonly string[]).includes(value);
}

export async function mapUnknownCourierStatus(
  client: SqlClient,
  input: { reviewId: string; mappedStatus: string; actorId: string },
): Promise<string | null> {
  if (!isShipmentStatus(input.mappedStatus)) throw new Error("Pick a shipment status.");
  const result = await client.query(
    `SELECT map_unknown_courier_status($1::bigint, $2::shipment_status, $3::bigint) AS errors`,
    [input.reviewId, input.mappedStatus, input.actorId],
  );
  const errors = result.rows[0]?.errors;
  return errors == null || text(errors) === "" ? null : text(errors);
}

export function statusChoiceLabel(status: ShipmentStatus): string {
  return shipmentStatusLabel(status);
}
