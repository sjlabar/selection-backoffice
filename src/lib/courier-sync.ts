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

async function applyOne(client: SqlClient, shipmentId: string, actor: string): Promise<string | null> {
  await client.query("SAVEPOINT tracking_apply");
  try {
    const applied = await client.query(
      `SELECT apply_tracking_status($1::bigint, $2::bigint) AS result`,
      [shipmentId, actor],
    );
    await client.query("RELEASE SAVEPOINT tracking_apply");
    if (text(applied.rows[0]?.result) === "held") {
      return "A tracking status was stored and did not move the shipment.";
    }
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT tracking_apply");
    await client.query("RELEASE SAVEPOINT tracking_apply");
    const message = error instanceof Error ? error.message : "Could not apply the tracking status.";
    if (/stock would go below 0/i.test(message)) {
      return "Stock would go below 0, so the status was stored and not applied.";
    }
    if (/tracking cannot move an order/i.test(message)) {
      return "The order is not Confirmed, so the status was stored and not applied.";
    }
    return "The tracking status was stored and not applied.";
  }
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

  for (const result of results) {
    const cn = normalizeCn(result.cn);
    const shipment = cn ? byCn.get(cn) : undefined;
    if (!shipment) {
      errors.push("A tracking response named a CN that was not requested.");
      continue;
    }
    if (result.error) errors.push(`${shipment.cn}: ${redactSecrets(result.error, secrets)}`);
    for (const event of result.events) {
      const key = trackingEventKey(event.eventAt, event.courierStatusRaw, event.location);
      const recorded = await client.query(
        `SELECT record_api_tracking_event(
           $1::bigint, $2::timestamptz, $3, $4, $5, $6::bigint
         ) AS result`,
        [shipment.id, event.eventAt.toISOString(), event.courierStatusRaw, event.location, key, actor],
      );
      const kind = text(recorded.rows[0]?.result);
      if (kind === "duplicate") duplicate += 1;
      else if (kind === "unknown") unknown += 1;
      else inserted += 1;
    }
    const applyError = await applyOne(client, shipment.id, actor);
    if (applyError) errors.push(`${shipment.cn}: ${applyError}`);
    await client.query(`UPDATE shipments SET last_tracking_sync_at = now() WHERE id = $1::bigint`, [shipment.id]);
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
  let stoppedEarly = false;
  for (const group of chunk(shipments, adapter.batchSize)) {
    if (timedOut()) {
      stoppedEarly = true;
      errors.push(TIME_LIMIT_MESSAGE);
      break;
    }
    try {
      const batch = await adapter.trackShipments(
        group.map((shipment) => shipment.cn),
        creds.secrets,
        { ...ctx, fetch: countingFetch, accountNo: account.account_no },
      );
      results.push(...batch);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tracking request failed.";
      errors.push(redactSecrets(message, creds.secrets.secretValues));
      for (const shipment of group) {
        results.push({ cn: shipment.cn, events: [], error: "Tracking request failed." });
      }
    }
  }

  const write = async () =>
    writeShipments(client, shipments, results, actor, creds.secrets.secretValues);

  const written = await withOptionalTx(client, isolate, write);
  const allErrors = [...errors, ...written.errors];
  const failedCalls = results.filter((result) => result.error).length;
  let status: AccountOutcome["status"] = "finished";
  if (stoppedEarly) {
    status = results.length === 0 ? "failed" : "partial";
  } else if (allErrors.length > 0 && written.inserted === 0 && written.duplicate === 0 && failedCalls === results.length) {
    status = "failed";
  } else if (allErrors.length > 0) {
    status = "partial";
  }
  return {
    status,
    shipments: results.length,
    inserted: written.inserted,
    duplicate: written.duplicate,
    unknown: written.unknown,
    httpCalls,
    errors: allErrors,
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
