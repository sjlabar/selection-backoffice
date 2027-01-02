import "server-only";
import { query } from "@/lib/db";

export type TrackingAccountRow = {
  id: string;
  courier_name: string;
  courier_code: string;
  account_no: string;
  account_type: string;
  is_active: boolean;
  api_enabled: boolean;
  booking_api_enabled: boolean;
  api_credential_ref: string | null;
  last_status: string | null;
  last_finished_at: Date | null;
  last_error: string | null;
  last_shipments: number | null;
  last_inserted: number | null;
  last_unknown: number | null;
};

export type UnknownStatusRow = {
  id: string;
  courier_name: string;
  courier_status_raw: string;
  sample_cn: string | null;
  seen_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
  notes: string | null;
};

export type TrackingRunRow = {
  id: string;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  trigger: string;
  shipments_considered: number;
  events_inserted: number;
  unknown_statuses: number;
  http_calls: number;
  accounts_skipped: number;
  error_summary: string | null;
  notes: string | null;
};

export function listTrackingAccounts(): Promise<TrackingAccountRow[]> {
  return query<TrackingAccountRow>(`
    SELECT
      a.id::text AS id,
      c.name AS courier_name,
      c.code AS courier_code,
      a.account_no,
      a.account_type::text AS account_type,
      a.is_active,
      a.api_enabled,
      a.booking_api_enabled,
      a.api_credential_ref,
      s.status AS last_status,
      s.finished_at AS last_finished_at,
      s.error_summary AS last_error,
      s.shipments_picked AS last_shipments,
      s.events_inserted AS last_inserted,
      s.unknown_statuses AS last_unknown
    FROM courier_accounts AS a
    JOIN couriers AS c ON c.id = a.courier_id
    LEFT JOIN LATERAL (
      SELECT status, finished_at, error_summary, shipments_picked, events_inserted, unknown_statuses
      FROM courier_tracking_sync_accounts
      WHERE courier_account_id = a.id
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    ) AS s ON true
    ORDER BY c.name, a.account_no
  `);
}

export type ApplyReviewRow = {
  id: string;
  cn: string;
  courier_name: string;
  courier_status_raw: string | null;
  shipment_status: string;
  order_status: string | null;
  reason: string;
  last_seen_at: Date;
};

export function listTrackingApplyReviews(): Promise<ApplyReviewRow[]> {
  return query<ApplyReviewRow>(`
    SELECT
      r.id::text AS id,
      r.cn,
      c.name AS courier_name,
      r.courier_status_raw,
      r.shipment_status::text AS shipment_status,
      r.order_status,
      r.reason,
      r.last_seen_at
    FROM courier_tracking_apply_reviews AS r
    JOIN shipments AS s ON s.id = r.shipment_id
    JOIN couriers AS c ON c.id = s.courier_id
    WHERE r.status = 'open'
    ORDER BY r.last_seen_at DESC, r.id
  `);
}

export function listUnknownCourierStatuses(): Promise<UnknownStatusRow[]> {
  return query<UnknownStatusRow>(`
    SELECT
      r.id::text AS id,
      c.name AS courier_name,
      r.courier_status_raw,
      r.sample_cn,
      r.seen_count,
      r.first_seen_at,
      r.last_seen_at,
      r.notes
    FROM courier_status_reviews AS r
    JOIN couriers AS c ON c.id = r.courier_id
    WHERE r.status = 'open'
    ORDER BY r.last_seen_at DESC, r.id
  `);
}

export function listTrackingRuns(): Promise<TrackingRunRow[]> {
  return query<TrackingRunRow>(`
    SELECT
      id::text AS id,
      started_at,
      finished_at,
      status,
      trigger,
      shipments_considered,
      events_inserted,
      unknown_statuses,
      http_calls,
      accounts_skipped,
      error_summary,
      notes
    FROM courier_tracking_sync_runs
    ORDER BY started_at DESC, id DESC
    LIMIT 15
  `);
}

export type ApiCallRow = {
  id: string;
  called_at: Date;
  courier_name: string;
  account_no: string;
  action: string;
  ok: boolean;
  http_status: number | null;
  request_summary: string;
  response_summary: string;
  called_by: string;
};

export function listRecentApiCalls(): Promise<ApiCallRow[]> {
  return query<ApiCallRow>(`
    SELECT
      c.id::text AS id,
      c.called_at,
      r.name AS courier_name,
      a.account_no,
      c.action,
      c.ok,
      c.http_status,
      c.request_summary,
      c.response_summary,
      u.display_name AS called_by
    FROM courier_api_calls AS c
    JOIN courier_accounts AS a ON a.id = c.courier_account_id
    JOIN couriers AS r ON r.id = a.courier_id
    JOIN users AS u ON u.id = c.called_by
    ORDER BY c.called_at DESC, c.id DESC
    LIMIT 20
  `);
}
