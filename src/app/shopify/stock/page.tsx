import Link from "next/link";
import { setShopifyStockSync } from "@/app/shopify/stock/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { parseShopifyLocationId } from "@/lib/shopify-inventory";
import {
  listStockPushFailed,
  listStockPushQueue,
  listStockPushSent,
  stockPushSettings,
  type StockPushLogRow,
  type StockPushQueueRow,
  type StockPushSettings,
} from "@/lib/shopify-stock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Shopify stock push" };

const TRIGGER_LABELS: Record<string, string> = {
  movement: "Movement",
  order_demand: "Order",
  reconcile: "Reconcile",
  manual: "Manual",
  sync_enabled: "Sync on",
};

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function triggerLabel(trigger: string): string {
  return TRIGGER_LABELS[trigger] ?? trigger;
}

function statusClass(status: string): string {
  if (status === "sent") return "badge ok";
  if (status === "failed" || status === "sending") return "badge warn";
  return "badge";
}

function exampleRow(notes: string | null, lastError: string | null): boolean {
  return isExampleText(notes) || isExampleText(lastError);
}

export default async function ShopifyStockPushPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const formError = one(params.error);
  const session = await getSession().catch(() => null);
  const canEdit = session ? hasPermission(session.roles, "edit_shopify_sync") : false;
  const locationId = parseShopifyLocationId(process.env.SHOPIFY_LOCATION_ID ?? "");

  let settings: StockPushSettings | null = null;
  let queue: StockPushQueueRow[] = [];
  let sent: StockPushLogRow[] = [];
  let failed: StockPushLogRow[] = [];
  let error: string | null = null;

  try {
    [settings, queue, sent, failed] = await Promise.all([
      stockPushSettings(),
      listStockPushQueue(),
      listStockPushSent(),
      listStockPushFailed(),
    ]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount =
    queue.filter((row) => exampleRow(row.notes, row.last_error)).length +
    sent.filter((row) => exampleRow(row.notes, row.last_error)).length +
    failed.filter((row) => exampleRow(row.notes, row.last_error)).length;
  const blocked = (settings?.openReviews ?? 0) > 0;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Shopify</p>
          <h1>Stock push</h1>
          <p className="lede">
            The software is the stock master. A push sets Shopify available to warehouse stock minus
            open demand (placed and confirmed), and never below zero. Damaged and production locations
            stay out of that number. Only a SKU with a Shopify inventory item is pushed.
          </p>
        </div>
        <p className="muted">
          <Link href="/shopify">Order sync</Link>
          {" · "}
          <Link href="/stock">Stock</Link>
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}
      {formError ? <p className="error">{formError}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these rows were inserted by{" "}
          <code>pnpm db:seed</code>. They are not the live store. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel" id="switch">
        <h2>Switch</h2>
        <p>
          Global stock push is <strong>{settings?.enabled ? "on" : "off"}</strong>.
          {settings?.updatedAt ? ` Updated ${formatPktDateTime(settings.updatedAt)}.` : ""}
        </p>
        <p className="muted">
          The default is off, and it stays off while opening-stock review rows are open.
          {blocked
            ? ` ${settings?.openReviews} open review ${settings?.openReviews === 1 ? "row blocks" : "rows block"} turning it on.`
            : " Opening review is clear."}{" "}
          A queued SKU waits {settings?.debounceSeconds ?? "60"} seconds so several changes send once.
          The quantity is the latest available at send time. Reconcile runs about every{" "}
          {settings?.reconcileMinutes ?? "60"} minutes. A row fails after {settings?.maxAttempts ?? "5"} tries.
        </p>
        <p className="muted">
          {locationId ? (
            <>
              Location <code>{locationId}</code>.
            </>
          ) : (
            <>Location is not set. Add SHOPIFY_LOCATION_ID before an apply.</>
          )}{" "}
          The command is a dry run until <code>--apply</code>.
        </p>
        <p className="muted">
          <code>pnpm shopify:push-stock</code>
          <br />
          <code>pnpm shopify:push-stock -- --apply</code>
        </p>
        {canEdit && settings ? (
          <form action={setShopifyStockSync}>
            <CsrfField />
            <input type="hidden" name="enabled" value={settings.enabled ? "false" : "true"} />
            <button type="submit" disabled={!settings.enabled && blocked}>
              {settings.enabled ? "Turn stock push off" : "Turn stock push on"}
            </button>
          </form>
        ) : (
          <p className="muted">Owner and Manager can change the switch.</p>
        )}
      </section>

      <section className="stack" id="queue">
        <h2>Queue</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Trigger</th>
                <th>Status</th>
                <th>Not before</th>
                <th>Tries</th>
                <th>Last error</th>
              </tr>
            </thead>
            <tbody>
              {queue.length === 0 ? (
                <tr>
                  <td colSpan={6}>Nothing is waiting to send.</td>
                </tr>
              ) : (
                queue.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.sku_code}</code>
                      {exampleRow(row.notes, row.last_error) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{triggerLabel(row.trigger)}</td>
                    <td>
                      <span className={statusClass(row.status)}>{row.status}</span>
                    </td>
                    <td>{formatPktDateTime(row.not_before)}</td>
                    <td>{row.attempts}</td>
                    <td>{row.last_error ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack" id="sent">
        <h2>Last pushes</h2>
        <p className="muted">Each sent row is the available quantity written to Shopify.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Qty</th>
                <th>Shopify before</th>
                <th>Location</th>
                <th>Trigger</th>
                <th>Sent</th>
              </tr>
            </thead>
            <tbody>
              {sent.length === 0 ? (
                <tr>
                  <td colSpan={6}>No stock has been pushed yet.</td>
                </tr>
              ) : (
                sent.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.sku_code}</code>
                      {exampleRow(row.notes, row.last_error) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.qty_sent ?? "—"}</td>
                    <td>{row.qty_shopify_before ?? "—"}</td>
                    <td>{row.shopify_location_id ?? "—"}</td>
                    <td>{triggerLabel(row.trigger)}</td>
                    <td>{row.sent_at ? formatPktDateTime(row.sent_at) : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack" id="failed">
        <h2>Failures</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Tries</th>
                <th>Queued</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {failed.length === 0 ? (
                <tr>
                  <td colSpan={4}>No failed pushes.</td>
                </tr>
              ) : (
                failed.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.sku_code}</code>
                      {exampleRow(row.notes, row.last_error) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.attempts}</td>
                    <td>{formatPktDateTime(row.queued_at)}</td>
                    <td>{row.last_error ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
