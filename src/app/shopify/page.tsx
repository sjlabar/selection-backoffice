import Link from "next/link";
import {
  checkShopifyStore,
  linkShopifyLine,
  linkShopifyVariant,
  resolveCancelReview,
  saveShopifyCutover,
  syncShopifyOrdersNow,
  syncShopifyProductsNow,
} from "@/app/shopify/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime } from "@/lib/format";
import { statusLabel } from "@/lib/order-format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { shopifyCredentialStatus } from "@/lib/shopify-auth";
import {
  listActiveSkuPicks,
  listOpenShopifyCancelReviews,
  listOpenShopifyVariantReviews,
  listResolvedShopifyCancelReviews,
  listShopifyProductSyncRuns,
  listShopifySyncOrderErrors,
  listShopifySyncRuns,
  listShopifyUnmatchedLines,
  listShopifyWebhookEvents,
  readShopifyCutoverSetting,
  type ShopifyCancelReviewRow,
  type ShopifyProductSyncRunRow,
  type ShopifyResolvedCancelRow,
  type ShopifySyncOrderErrorRow,
  type ShopifySyncRunRow,
  type ShopifyUnmatchedLine,
  type ShopifyVariantReviewRow,
  type ShopifyWebhookRow,
  type SkuPick,
} from "@/lib/shopify-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Shopify" };

function statusClass(status: string): string {
  if (status === "finished") return "badge ok";
  if (status === "failed") return "badge warn";
  return "badge";
}

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function karachiDateInput(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return text.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

function SkuSelect({ skus }: { skus: SkuPick[] }) {
  return (
    <select name="sku_id" required defaultValue="">
      <option value="">Pick a SKU</option>
      {skus.map((sku) => (
        <option key={sku.id} value={sku.id}>
          {sku.sku_code}
          {sku.product_name ? ` · ${sku.product_name}` : ""}
        </option>
      ))}
    </select>
  );
}

export default async function ShopifySyncPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const formError = one(params.error);

  let runs: ShopifySyncRunRow[] = [];
  let productRuns: ShopifyProductSyncRunRow[] = [];
  let events: ShopifyWebhookRow[] = [];
  let unmatched: ShopifyUnmatchedLine[] = [];
  let variants: ShopifyVariantReviewRow[] = [];
  let cancels: ShopifyCancelReviewRow[] = [];
  let resolvedCancels: ShopifyResolvedCancelRow[] = [];
  let skus: SkuPick[] = [];
  let cutoverAt = "";
  let orderErrors: ShopifySyncOrderErrorRow[] = [];
  let error: string | null = null;
  const session = await getSession().catch(() => null);
  const canEdit = session ? hasPermission(session.roles, "edit_shopify_sync") : false;
  const credentials = shopifyCredentialStatus();

  try {
    [runs, productRuns, events, unmatched, variants, cancels, resolvedCancels, skus, cutoverAt, orderErrors] = await Promise.all([
      listShopifySyncRuns(),
      listShopifyProductSyncRuns(),
      listShopifyWebhookEvents(),
      listShopifyUnmatchedLines(),
      listOpenShopifyVariantReviews(),
      listOpenShopifyCancelReviews(),
      listResolvedShopifyCancelReviews(),
      listActiveSkuPicks(),
      readShopifyCutoverSetting(),
      listShopifySyncOrderErrors(),
    ]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount =
    runs.filter((run) => (run.error_summary ?? "").startsWith("EXAMPLE:")).length +
    productRuns.filter((run) => (run.error_summary ?? "").startsWith("EXAMPLE:")).length +
    events.filter((event) => event.example).length +
    variants.filter((row) => row.example).length +
    cancels.filter((row) => row.example).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Shopify</p>
          <h1>Order sync</h1>
          <p className="lede">
            A working copy of Shopify orders and a read-only link from variants to existing SKUs. New
            orders are Placed. A cancel before dispatch becomes Cancelled. A cancel after dispatch stays
            on the current status and opens a review. No SKU is created, and nothing is written back to
            Shopify.
          </p>
        </div>
        <p className="muted">
          {runs.length} order polls · {productRuns.length} product polls · {unmatched.length} unmatched
          lines · {variants.length} unmatched variants · {cancels.length} cancel reviews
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

      <section className="panel" id="poll">
        <h2>Poll</h2>
        <p className="muted">
          Staff cannot run a shell on the host. Use the buttons below. Both polls only send GraphQL
          queries. They do not write to Shopify, open Google Sheets, or call a courier. Stock is a
          separate push and stays off: <Link href="/shopify/stock">Shopify stock push</Link>.
        </p>
        <p className="muted">
          Store credentials:{" "}
          {credentials.ready
            ? credentials.hasClientCredentials
              ? "client credentials are set."
              : "SHOPIFY_ADMIN_TOKEN fallback is set."
            : `missing ${credentials.missing.join(", ")}.`}{" "}
          Webhooks still use <code>SHOPIFY_WEBHOOK_SECRET</code>.
        </p>
        <p>
          Order cutover start:{" "}
          <strong>{cutoverAt.trim() ? formatPktDateTime(new Date(cutoverAt)) : "not set"}</strong>.
          Automatic polling does nothing until this is set. A Shopify order created before it is
          never inserted. Later updates still apply to a pre-cutover order that is already stored.
          Import the history sheet first.
        </p>
        {canEdit ? (
          <div className="stack">
            <form className="inline-form" action={saveShopifyCutover}>
              <CsrfField />
              <label>
                Cutover start
                <input type="date" name="cutover_at" required defaultValue={karachiDateInput(cutoverAt)} />
              </label>
              <button type="submit">Save cutover</button>
            </form>
            <form className="inline-form" action={syncShopifyOrdersNow}>
              <CsrfField />
              <button type="submit">Sync orders now</button>
            </form>
            <form className="inline-form" action={syncShopifyProductsNow}>
              <CsrfField />
              <button type="submit">Sync products now</button>
            </form>
            <form className="inline-form" action={checkShopifyStore}>
              <CsrfField />
              <button type="submit">Check connection</button>
            </form>
          </div>
        ) : (
          <p className="muted">Sync, the connection check, and the cutover start need edit access.</p>
        )}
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
                  <td colSpan={10}>No order polls yet.</td>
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

      <section className="stack" id="order-errors">
        <h2>Skipped orders</h2>
        <p className="muted">
          One bad order is skipped so the rest of the poll can finish. Each row is the order number
          and the reason.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Run</th>
                <th>Order</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {orderErrors.length === 0 ? (
                <tr>
                  <td colSpan={4}>No skipped orders.</td>
                </tr>
              ) : (
                orderErrors.map((row) => (
                  <tr key={row.id}>
                    <td>{formatPktDateTime(row.created_at)}</td>
                    <td>{row.run_id}</td>
                    <td>{row.order_no ?? "—"}</td>
                    <td>{row.reason}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack">
        <h2>Product sync</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Products</th>
                <th>Variants</th>
                <th>Linked</th>
                <th>Unchanged</th>
                <th>Unmatched</th>
                <th>Conflict</th>
                <th>Error</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              {productRuns.length === 0 ? (
                <tr>
                  <td colSpan={10}>No product polls yet.</td>
                </tr>
              ) : (
                productRuns.map((run) => (
                  <tr key={run.id}>
                    <td>
                      {run.id}
                      {(run.error_summary ?? "").startsWith("EXAMPLE:") ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>
                      <span className={statusClass(run.status)}>{run.status}</span>
                    </td>
                    <td>{run.products_read}</td>
                    <td>{run.variants_read}</td>
                    <td>{run.variants_linked}</td>
                    <td>{run.variants_unchanged}</td>
                    <td>{run.variants_unmatched}</td>
                    <td>{run.variants_conflict}</td>
                    <td>{run.rows_error}</td>
                    <td>{formatPktDateTime(run.started_at)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {productRuns.some((run) => run.error_summary && !(run.error_summary ?? "").startsWith("EXAMPLE:")) ? (
          <ul>
            {productRuns
              .filter((run) => run.error_summary && !(run.error_summary ?? "").startsWith("EXAMPLE:"))
              .map((run) => (
                <li key={`${run.id}-product-error`}>
                  Product run {run.id}: {run.error_summary}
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

      <section className="stack" id="variants">
        <h2>Unmatched variants</h2>
        <p className="muted">
          A variant is listed when its SKU text is not an existing SKU or alias, or when linking it
          would replace a different variant. Pick a SKU to store the Shopify ids and, when the text is
          a new spelling, an alias with source shopify. Waiting order lines with that text are matched.
          No SKU is created.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th>Variant</th>
                <th>SKU text</th>
                <th>Shopify ids</th>
                <th>Note</th>
                <th>Link</th>
              </tr>
            </thead>
            <tbody>
              {variants.length === 0 ? (
                <tr>
                  <td colSpan={6}>No unmatched Shopify variants.</td>
                </tr>
              ) : (
                variants.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {row.product_title ?? "—"}
                      {row.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.variant_title ?? "—"}</td>
                    <td>{row.sku_text ?? "—"}</td>
                    <td>
                      {row.shopify_variant_id}
                      {row.shopify_inventory_item_id ? ` · item ${row.shopify_inventory_item_id}` : ""}
                    </td>
                    <td>{row.conflict_note ?? "No SKU match"}</td>
                    <td>
                      <form className="inline-form" action={linkShopifyVariant}>
                        <CsrfField />
                        <input type="hidden" name="review_id" value={row.id} />
                        <SkuSelect skus={skus} />
                        <button type="submit">Link SKU</button>
                      </form>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack" id="lines">
        <h2>Unmatched lines</h2>
        <p className="muted">
          A line stays here when the Shopify variant is not on a SKU and the SKU text is not an alias.
          Linking a line saves an alias when the text is not already that SKU, and matches every waiting
          line with the same text. Blank or &quot;SKU missing&quot; is linked on that line only and is not saved
          as an alias. No SKU is created.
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
                <th>Link</th>
              </tr>
            </thead>
            <tbody>
              {unmatched.length === 0 ? (
                <tr>
                  <td colSpan={6}>No unmatched Shopify lines.</td>
                </tr>
              ) : (
                unmatched.map((line) => (
                  <tr key={line.order_line_id}>
                    <td>
                      <Link href={`/orders/${line.order_id}`}>{line.order_no}</Link>
                      {line.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{line.line_no}</td>
                    <td>{line.product_title ?? "—"}</td>
                    <td>{line.sku_text_raw ?? "—"}</td>
                    <td>{line.reason ?? line.review_status ?? "Open"}</td>
                    <td>
                      <form className="inline-form" action={linkShopifyLine}>
                        <CsrfField />
                        <input type="hidden" name="order_line_id" value={line.order_line_id} />
                        <SkuSelect skus={skus} />
                        <button type="submit">Link SKU</button>
                      </form>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack" id="cancels">
        <h2>Cancel after dispatch</h2>
        <p className="muted">
          Shopify cancelled these orders after they were Dispatched, Delivered, or Returned. The status
          in this app is unchanged. Stop the parcel with the courier, or receive it on the returns
          screen when it comes back. Mark the row resolved once that is done. Resolving does not change
          the order.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Status kept</th>
                <th>Shopify</th>
                <th>Cancelled</th>
                <th>Opened</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {cancels.length === 0 ? (
                <tr>
                  <td colSpan={6}>No cancel reviews.</td>
                </tr>
              ) : (
                cancels.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/orders/${row.order_id}`}>{row.order_no}</Link>
                      {row.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{statusLabel(row.kept_status)}</td>
                    <td>{row.shopify_status_raw ?? "—"}</td>
                    <td>{row.cancelled_at ? formatPktDateTime(row.cancelled_at) : "—"}</td>
                    <td>{formatPktDateTime(row.opened_at)}</td>
                    <td>
                      <form className="inline-form" action={resolveCancelReview}>
                        <CsrfField />
                        <input type="hidden" name="review_id" value={row.id} />
                        <button type="submit">Mark resolved</button>
                      </form>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {resolvedCancels.length > 0 ? (
          <>
            <h3>Resolved</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Status kept</th>
                    <th>Resolved</th>
                    <th>By</th>
                  </tr>
                </thead>
                <tbody>
                  {resolvedCancels.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Link href={`/orders/${row.order_id}`}>{row.order_no}</Link>
                        {row.example ? <span className="badge warn"> Example</span> : null}
                      </td>
                      <td>{statusLabel(row.kept_status)}</td>
                      <td>{formatPktDateTime(row.resolved_at)}</td>
                      <td>{row.resolved_by ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
