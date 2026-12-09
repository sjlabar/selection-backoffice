import { listOpenReviews, listSkus } from "@/lib/catalog";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Products" };

function colourLabel(colourNo: number | null): string {
  return colourNo === null ? "Single colour" : String(colourNo);
}

export default async function ProductsPage() {
  let skus: Awaited<ReturnType<typeof listSkus>> = [];
  let reviews: Awaited<ReturnType<typeof listOpenReviews>> = [];
  let error: string | null = null;

  try {
    [skus, reviews] = await Promise.all([listSkus(), listOpenReviews()]);
  } catch (err) {
    error = safeDbError(err);
  }

  const exampleCount = skus.filter((row) => isExampleText(row.notes)).length;
  const productCount = new Set(skus.map((row) => row.product_code)).size;

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Products</p>
          <h1>SKU list</h1>
          <p className="lede">
            Read only. A product is the full code including the letter. The trailing number is the
            colour. Cost is hidden until sign-in exists, and only the Owner is meant to see it.
          </p>
        </div>
        <p className="muted">
          {skus.length} SKUs · {productCount} products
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

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th>Name</th>
              <th>Type</th>
              <th>Colour</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {skus.length === 0 ? (
              <tr>
                <td colSpan={6}>No SKUs yet. Run pnpm db:seed for example rows, or add products later.</td>
              </tr>
            ) : (
              skus.map((row) => (
                <tr key={row.sku_code}>
                  <td>
                    <code>{row.sku_code}</code>
                    {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                    {row.is_legacy_code ? <span className="badge"> Legacy</span> : null}
                  </td>
                  <td>
                    <code>{row.product_code}</code>
                  </td>
                  <td>{row.product_name ?? "—"}</td>
                  <td>{row.product_type}</td>
                  <td>{colourLabel(row.colour_no)}</td>
                  <td>
                    <span className={row.sku_status === "active" ? "badge ok" : "badge"}>
                      {row.sku_status}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <section>
        <div className="section-head">
          <h2>SKU review queue</h2>
          <p className="muted">{reviews.length} open</p>
        </div>
        <p className="muted">
          Texts that did not match a SKU. Nothing here creates a product. New codes, when a person
          adds them later, are SEL- only.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Text</th>
                <th>Source</th>
                <th>Reason</th>
                <th>Opened</th>
              </tr>
            </thead>
            <tbody>
              {reviews.length === 0 ? (
                <tr>
                  <td colSpan={4}>No open review rows.</td>
                </tr>
              ) : (
                reviews.map((row) => (
                  <tr key={`${row.source}:${row.raw_text}`}>
                    <td>{row.raw_text}</td>
                    <td>{row.source}</td>
                    <td>{row.reason}</td>
                    <td>{formatPktDateTime(row.created_at)}</td>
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
