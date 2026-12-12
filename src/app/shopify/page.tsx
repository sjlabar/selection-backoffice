import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime } from "@/lib/format";
import {
  listShopifySyncRuns,
  listShopifyUnmatchedLines,
  listShopifyWebhookEvents,
  type ShopifySyncRunRow,
  type ShopifyUnmatchedLine,
  type ShopifyWebhookRow,
} from "@/lib/shopify-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Shopify" };

function statusClass(status: string): string {
  if (status === "finished") return "badge ok";
  if (status === "failed") return "badge warn";
  return "badge";
}

export default async function ShopifySyncPage() {
  let runs: ShopifySyncRunRow[] = [];
  let events: ShopifyWebhookRow[] = [];
  let unmatched: ShopifyUnmatchedLine[] = [];
  let error: string | null = null;

  try {
    [runs, events, unmatched] = await Promise.all([
      listShopifySyncRuns(),
      listShopifyWebhookEvents(),
      listShopifyUnmatchedLines(),
    ]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount =
    runs.filter((run) => (run.error_summary ?? "").startsWith("EXAMPLE:")).length +
    events.filter((event) => event.example).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Shopify</p>
          <h1>Order sync</h1>
          <p className="lede">
            A working copy of Shopify orders. New orders are Placed. A cancel before dispatch becomes
            Cancelled. Fulfilment, CN, stock, and later statuses stay in this app. The poll only reads
            the Admin API.
          </p>
        </div>
        <p className="muted">
          {runs.length} runs · {events.length} webhooks · {unmatched.length} unmatched lines
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these rows were inserted by{" "}
          <code>pnpm db:seed</code>. They are not the live store. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>Poll</h2>
        <p className="muted">
          <code>pnpm shopify:sync -- --since=YYYY-MM-DD</code>
        </p>
        <p className="muted">
          Uses <code>SHOPIFY_STORE_DOMAIN</code> and <code>SHOPIFY_ADMIN_TOKEN</code>. Webhooks use{" "}
          <code>SHOPIFY_WEBHOOK_SECRET</code>. The command does not send a mutation, and it does not
          open Google Sheets or a courier portal.
        </p>
      </section>

      <section className="stack">
        <h2>Sync runs</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Since</th>
                <th>Read</th>
                <th>Upserted</th>
                <th>Unchanged</th>
                <th>Unmatched</th>
                <th>Error</th>
                <th>Pages</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={10}>No polls yet.</td>
                </tr>
              ) : (
                runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      {run.id}
                      {(run.error_summary ?? "").startsWith("EXAMPLE:") ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>
                      <span className={statusClass(run.status)}>{run.status}</span>
                    </td>
                    <td>{formatPktDateTime(run.since_at)}</td>
                    <td>{run.orders_read}</td>
                    <td>{run.orders_upserted}</td>
                    <td>{run.orders_unchanged}</td>
                    <td>{run.lines_unmatched}</td>
                    <td>{run.orders_error}</td>
                    <td>{run.pages_read}</td>
                    <td>{formatPktDateTime(run.started_at)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {runs.some((run) => run.error_summary && !(run.error_summary ?? "").startsWith("EXAMPLE:")) ? (
          <ul>
            {runs
              .filter((run) => run.error_summary && !(run.error_summary ?? "").startsWith("EXAMPLE:"))
              .map((run) => (
                <li key={`${run.id}-error`}>
                  Run {run.id}: {run.error_summary}
                </li>
              ))}
          </ul>
        ) : null}
      </section>

      <section className="stack">
        <h2>Webhook events</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Received</th>
                <th>Topic</th>
                <th>Webhook</th>
                <th>Shop</th>
                <th>Order</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {events.length === 0 ? (
                <tr>
                  <td colSpan={6}>No webhooks yet.</td>
                </tr>
              ) : (
                events.map((event) => (
                  <tr key={event.id}>
                    <td>{formatPktDateTime(event.received_at)}</td>
                    <td>{event.topic}</td>
                    <td>
                      {event.webhook_id}
                      {event.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{event.shop_domain ?? "—"}</td>
                    <td>
                      {event.order_id && event.order_no ? (
                        <Link href={`/orders/${event.order_id}`}>{event.order_no}</Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>{event.process_error ?? (event.processed_at ? "Processed" : "Waiting")}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack">
        <h2>Unmatched lines</h2>
        <p className="muted">
          A line stays here when the Shopify variant is not on a SKU and the SKU text is not an alias.
          The line is not dropped. No SKU is created.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Line</th>
                <th>Product</th>
                <th>SKU text</th>
                <th>Review</th>
              </tr>
            </thead>
            <tbody>
              {unmatched.length === 0 ? (
                <tr>
                  <td colSpan={5}>No unmatched Shopify lines.</td>
                </tr>
              ) : (
                unmatched.map((line) => (
                  <tr key={`${line.order_id}-${line.line_no}`}>
                    <td>
                      <Link href={`/orders/${line.order_id}`}>{line.order_no}</Link>
                      {line.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{line.line_no}</td>
                    <td>{line.product_title ?? "—"}</td>
                    <td>{line.sku_text_raw ?? "—"}</td>
                    <td>{line.reason ?? line.review_status ?? "Open"}</td>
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
