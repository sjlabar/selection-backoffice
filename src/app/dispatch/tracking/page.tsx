import { mapUnknownStatus, setAccountBooking, setAccountTracking } from "@/app/dispatch/tracking/actions";
import { CsrfField } from "@/components/csrf-field";
import { SHIPMENT_STATUSES, statusChoiceLabel } from "@/lib/courier-sync";
import {
  listRecentApiCalls,
  listTrackingAccounts,
  listTrackingApplyReviews,
  listTrackingRuns,
  listUnknownCourierStatuses,
  type ApiCallRow,
  type ApplyReviewRow,
  type TrackingAccountRow,
  type TrackingRunRow,
  type UnknownStatusRow,
} from "@/lib/courier-tracking-admin";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Courier tracking" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function statusClass(status: string | null): string {
  if (status === "finished") return "badge ok";
  if (status === "failed" || status === "partial" || status === "skipped") return "badge warn";
  return "badge";
}

export default async function CourierTrackingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const formError = one(params.error);
  const session = await getSession();
  const canEdit = session ? hasPermission(session.roles, "edit_courier_tracking") : false;

  let accounts: TrackingAccountRow[] = [];
  let unknown: UnknownStatusRow[] = [];
  let applyReviews: ApplyReviewRow[] = [];
  let runs: TrackingRunRow[] = [];
  let calls: ApiCallRow[] = [];
  let error: string | null = null;
  try {
    [accounts, unknown, applyReviews, runs, calls] = await Promise.all([
      listTrackingAccounts(),
      listUnknownCourierStatuses(),
      listTrackingApplyReviews(),
      listTrackingRuns(),
      listRecentApiCalls(),
    ]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount =
    unknown.filter((row) => isExampleText(row.notes)).length +
    runs.filter((run) => isExampleText(run.notes) || isExampleText(run.error_summary)).length +
    calls.filter((call) => isExampleText(call.request_summary) || isExampleText(call.response_summary)).length;
  const accountsOn = accounts.filter((account) => account.api_enabled).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Dispatch</p>
          <h1>Courier tracking</h1>
          <p className="lede">
            <code>pnpm couriers:sync-tracking</code> or Hostinger cron on{" "}
            <code>/api/couriers/cron/tracking</code> asks each account with tracking on for open CNs
            and stores the scans. Booking is a separate switch and stays off until it is turned on.
            Payment status is not set from tracking.
            An unknown wording waits here until it is mapped.
          </p>
        </div>
        <p className="muted">
          {accountsOn === 1 ? "1 account on" : `${accountsOn} accounts on`}
          {" · "}
          {unknown.length === 1 ? "1 unknown" : `${unknown.length} unknown`}
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}
      {formError ? <p className="error">{formError}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong>{" "}
          {exampleCount === 1 ? "1 of these rows was" : `${exampleCount} of these rows were`} inserted by{" "}
          <code>pnpm db:seed</code>.
          They are not a courier portal. Remove them with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel" id="accounts">
        <h2>Accounts</h2>
        <p className="muted">
          Tracking is off until it is turned on. The credential prefix is the environment variable name, not
          the secret. Leopards reads <code>PREFIX_API_KEY</code> and <code>PREFIX_API_PASSWORD</code>. PostEx
          reads <code>PREFIX_TOKEN</code>. Trax reads <code>PREFIX_API_KEY</code>. TCS reads{" "}
          <code>PREFIX_CLIENT_ID</code> and <code>PREFIX_CLIENT_SECRET</code>. M&amp;P reads{" "}
          <code>PREFIX_USERNAME</code> and <code>PREFIX_PASSWORD</code>. For account 18A675 use prefix{" "}
          <code>MNP</code> and set <code>MNP_USERNAME</code> and <code>MNP_PASSWORD</code>. If those are
          unset, tracking falls back to the public CN lookup.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th>Tracking</th>
                <th>Booking</th>
                <th>Last sync</th>
                <th>Result</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => (
                <tr key={account.id}>
                  <td>
                    {account.courier_name} {account.account_no}
                    <div className="muted">{account.account_type.replaceAll("_", " ")}</div>
                  </td>
                  <td>
                    <span className={account.api_enabled ? "badge ok" : "badge"}>
                      {account.api_enabled ? "On" : "Off"}
                    </span>
                    {account.api_credential_ref ? (
                      <div className="muted">{account.api_credential_ref}</div>
                    ) : null}
                  </td>
                  <td>
                    <span className={account.booking_api_enabled ? "badge ok" : "badge"}>
                      {account.booking_api_enabled ? "On" : "Off"}
                    </span>
                    {canEdit ? (
                      <form action={setAccountBooking} className="inline-form">
                        <CsrfField />
                        <input type="hidden" name="account_id" value={account.id} />
                        <input type="hidden" name="enabled" value={account.booking_api_enabled ? "false" : "true"} />
                        {account.booking_api_enabled ? null : (
                          <input
                            name="credential_ref"
                            defaultValue={account.api_credential_ref ?? ""}
                            placeholder="ENV prefix"
                            aria-label={`Booking prefix for ${account.courier_name} ${account.account_no}`}
                            autoComplete="off"
                          />
                        )}
                        <button type="submit">{account.booking_api_enabled ? "Turn booking off" : "Turn booking on"}</button>
                      </form>
                    ) : null}
                  </td>
                  <td>
                    {account.last_finished_at ? formatPktDateTime(account.last_finished_at) : "—"}
                    {account.last_status ? (
                      <div>
                        <span className={statusClass(account.last_status)}>{account.last_status}</span>
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {account.last_error ? (
                      <span className="muted">{account.last_error}</span>
                    ) : account.last_shipments != null ? (
                      <span className="muted">
                        {account.last_shipments} CNs · {account.last_inserted ?? 0} new ·{" "}
                        {account.last_unknown ?? 0} unknown
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {canEdit ? (
                      <form action={setAccountTracking} className="inline-form">
                        <CsrfField />
                        <input type="hidden" name="account_id" value={account.id} />
                        <input type="hidden" name="enabled" value={account.api_enabled ? "false" : "true"} />
                        {account.api_enabled ? null : (
                          <input
                            name="credential_ref"
                            defaultValue={account.api_credential_ref ?? ""}
                            placeholder="ENV prefix"
                            aria-label={`Credential prefix for ${account.courier_name} ${account.account_no}`}
                            autoComplete="off"
                          />
                        )}
                        <button type="submit">{account.api_enabled ? "Turn off" : "Turn on"}</button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" id="booking">
        <h2>Booking calls</h2>
        <p className="muted">
          Book, cancel, and loadsheet calls are listed here. The summary has no password. A failed call
          leaves the order unbooked.
        </p>
        {calls.length === 0 ? (
          <p className="muted">No booking call has been logged.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Account</th>
                  <th>Call</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((call) => (
                  <tr key={call.id}>
                    <td>
                      {formatPktDateTime(call.called_at)}
                      <div className="muted">{call.called_by}</div>
                    </td>
                    <td>
                      {call.courier_name} {call.account_no}
                    </td>
                    <td>
                      {call.action}
                      {call.http_status ? ` · HTTP ${call.http_status}` : ""}
                      <div className="muted">{call.request_summary}</div>
                    </td>
                    <td>
                      <span className={call.ok ? "badge ok" : "badge warn"}>{call.ok ? "Saved" : "Failed"}</span>
                      <div className="muted">{call.response_summary}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" id="apply-review">
        <h2>Delivered or returned, not applied</h2>
        <p className="muted">
          The courier reported a final status, but the parcel or order did not move. The next sync tries again.
        </p>
        {applyReviews.length === 0 ? (
          <p className="muted">None open.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>CN</th>
                  <th>Courier</th>
                  <th>Courier status</th>
                  <th>Parcel</th>
                  <th>Order</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {applyReviews.map((row) => (
                  <tr key={row.id}>
                    <td>{row.cn}</td>
                    <td>{row.courier_name}</td>
                    <td>{row.courier_status_raw ?? "—"}</td>
                    <td>{row.shipment_status}</td>
                    <td>{row.order_status ?? "—"}</td>
                    <td>{row.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" id="unknown">
        <h2>Unknown statuses</h2>
        <p className="muted">
          These wordings were not in the verified map. They are stored and not applied until someone maps them.
        </p>
        {unknown.length === 0 ? (
          <p className="muted">None open.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Courier</th>
                  <th>Wording</th>
                  <th>Sample CN</th>
                  <th>Seen</th>
                  <th>Last seen</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {unknown.map((row) => (
                  <tr key={row.id}>
                    <td>{row.courier_name}</td>
                    <td>
                      {row.courier_status_raw}
                      {isExampleText(row.notes) ? <div className="muted">Example</div> : null}
                    </td>
                    <td>{row.sample_cn ?? "—"}</td>
                    <td>{row.seen_count}</td>
                    <td>{formatPktDateTime(row.last_seen_at)}</td>
                    <td>
                      {canEdit ? (
                        <form action={mapUnknownStatus} className="inline-form">
                          <CsrfField />
                          <input type="hidden" name="review_id" value={row.id} />
                          <select name="mapped_status" required defaultValue="">
                            <option value="">Map to</option>
                            {SHIPMENT_STATUSES.map((status) => (
                              <option key={status} value={status}>
                                {statusChoiceLabel(status)}
                              </option>
                            ))}
                          </select>
                          <button type="submit">Map</button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" id="runs">
        <h2>Sync runs</h2>
        {runs.length === 0 ? (
          <p className="muted">No sync has run yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Status</th>
                  <th>CNs</th>
                  <th>New events</th>
                  <th>Unknown</th>
                  <th>HTTP</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td>{formatPktDateTime(run.finished_at ?? run.started_at)}</td>
                    <td>
                      <span className={statusClass(run.status)}>{run.status}</span>
                    </td>
                    <td>{run.shipments_considered}</td>
                    <td>{run.events_inserted}</td>
                    <td>{run.unknown_statuses}</td>
                    <td>{run.http_calls}</td>
                    <td className="muted">{run.error_summary ?? run.notes ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
