import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { isExampleText } from "@/lib/format";
import {
  failedSyncCount,
  listLocations,
  listOpeningReview,
  listStock,
  shopifySyncEnabled,
  type LocationOption,
  type OpeningReviewRow,
  type StockListRow,
} from "@/lib/stock";
import { parseStockListFilters, shopifySyncLabel } from "@/lib/stock-format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Stock" };

export default async function StockPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = parseStockListFilters(params);
  const formKey = [filters.q, filters.location, filters.low, filters.negative].join("\0");
  const session = await getSession().catch(() => null);
  const canEditSku = session ? hasPermission(session.roles, "edit_products") : false;

  let rows: StockListRow[] = [];
  let locations: LocationOption[] = [];
  let review: OpeningReviewRow[] = [];
  let syncOn = false;
  let failed = 0;
  let error: string | null = null;

  try {
    [rows, locations, review, syncOn, failed] = await Promise.all([
      listStock(filters),
      listLocations(),
      listOpeningReview(),
      shopifySyncEnabled(),
      failedSyncCount(),
    ]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount = rows.filter((row) => isExampleText(row.notes)).length;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Stock</p>
          <h1>On hand by SKU</h1>
          <p className="lede">
            Stock is the sum of movements. Warehouse is the sellable quantity. Damaged, printing,
            cutting, embroidery, and dhobi are not sellable and are not pushed to Shopify. Open
            demand is placed and confirmed orders. Available is sellable minus that demand.
          </p>
        </div>
        <p className="muted">
          <Link href="/stock/counts">Opening count</Link>
          {" · "}
          <Link href="/stock/adjustments">Adjustments</Link>
          {canEditSku ? (
            <>
              {" · "}
              <Link href="/products/new">Add a SKU</Link>
            </>
          ) : null}
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {exampleCount > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> {exampleCount} of these SKUs were inserted by{" "}
          <code>pnpm db:seed</code>. They are not the stock sheet. Remove them with{" "}
          <code>pnpm db:purge-example</code> before a real import.
        </p>
      ) : null}

      <section className="panel" id="shopify">
        <h2>Shopify stock push</h2>
        <p className="muted">
          {syncOn
            ? "The global switch is on. pnpm shopify:push-stock -- --apply sets Shopify available to warehouse stock minus open demand."
            : "The global switch is off, so a new change is not queued and nothing is sent."}{" "}
          {review.length > 0
            ? `${review.length} open opening-review ${review.length === 1 ? "row blocks" : "rows block"} turning it on.`
            : "Opening review is clear. The switch stays off until an owner or a manager turns it on."}{" "}
          Failed pushes: {failed}. <Link href="/shopify/stock">Stock push</Link> is for the owner and the manager.
        </p>
      </section>

      <section className="panel">
        <form key={formKey} className="filters" method="get" action="/stock">
          <label className="search">
            Search
            <input
              name="q"
              defaultValue={filters.q}
              placeholder="SKU or product"
              autoComplete="off"
            />
          </label>
          <label>
            Location
            <select name="location" defaultValue={filters.location}>
              <option value="">All</option>
              {locations.map((location) => (
                <option key={location.code} value={location.code}>
                  {location.code} · {location.name}
                </option>
              ))}
            </select>
          </label>
          <label className="choice">
            <input type="checkbox" name="low" value="1" defaultChecked={filters.low} />
            Low or zero sellable
          </label>
          <label className="choice">
            <input type="checkbox" name="negative" value="1" defaultChecked={filters.negative} />
            Negative sellable
          </label>
          <div className="actions">
            <button type="submit">Filter</button>
            <Link href="/stock">Clear</Link>
          </div>
        </form>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>WH</th>
                <th>DMG</th>
                <th>Other</th>
                <th>Sellable</th>
                <th>Open demand</th>
                <th>Available</th>
                <th>Shopify</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8}>No SKUs match. Run pnpm db:seed for example stock.</td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.sku_id}>
                    <td>
                      <Link href={`/stock/skus/${row.sku_id}`}>
                        <code>{row.sku_code}</code>
                      </Link>
                      {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                      {row.product_name ? <div className="muted">{row.product_name}</div> : null}
                    </td>
                    <td>{row.qty_wh}</td>
                    <td>{row.qty_dmg}</td>
                    <td>{row.qty_other}</td>
                    <td className={row.qty_sellable < 0 ? "qty-out" : undefined}>{row.qty_sellable}</td>
                    <td>{row.qty_open_demand}</td>
                    <td className={row.qty_available < 0 ? "qty-out" : undefined}>
                      {row.qty_available}
                    </td>
                    <td>{shopifySyncLabel({ globalEnabled: syncOn, status: row.sync_status })}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <p className="muted">
          Other is printing, embroidery, cutting, and dhobi. DMG is damaged. Neither is sellable.
        </p>
      </section>

      <section className="panel" id="opening">
        <h2>Opening stock review</h2>
        <p className="muted">
          Negative, blank, zero, non-numeric, duplicate, unmatched, and not-counted lines wait here.
          They are not posted as stock. Open rows block turning Shopify stock sync on. Counts are
          entered on <Link href="/stock/counts">Opening count</Link>.
        </p>
        {review.length === 0 ? (
          <p className="muted">No open review rows.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sheet SKU</th>
                  <th>Location</th>
                  <th>Sheet qty</th>
                  <th>Issue</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {review.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.sheet_sku_text}</code>
                    </td>
                    <td>{row.location_code ?? "—"}</td>
                    <td>{row.sheet_qty_text === "" || row.sheet_qty_text === null ? "blank" : row.sheet_qty_text}</td>
                    <td>{row.issue.replaceAll("_", " ")}</td>
                    <td>{row.note ?? "—"}</td>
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
