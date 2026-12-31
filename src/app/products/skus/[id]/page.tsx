import Link from "next/link";
import { notFound } from "next/navigation";
import { updateSkuAction } from "@/app/products/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError, withTransaction } from "@/lib/db";
import { formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { getSkuMaster, type SkuMasterRow } from "@/lib/sku-master";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Edit SKU" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function EditSkuPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();
  const query = await searchParams;
  const notice = one(query.notice);
  const error = one(query.error);

  const session = await getSession().catch(() => null);
  const includeCost = session ? hasPermission(session.roles, "view_cost_and_profit") : false;

  let sku: SkuMasterRow | null = null;
  let loadError: string | null = null;
  try {
    sku = await withTransaction((client) => getSkuMaster(client, id, includeCost));
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !sku) notFound();

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/products">Products</Link>
      </p>
      <header>
        <p className="eyebrow">Products</p>
        <h1>
          <code>{sku?.sku_code ?? "SKU"}</code>
        </h1>
        <p className="lede">
          The code stays as it is. Descriptive fields, selling price, and status can change. Cost is
          a new history row, and only the Owner can set it.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="banner">{notice}</p> : null}

      {sku && isExampleText(sku.notes) ? (
        <p className="banner">
          <strong>Example data.</strong> This SKU was inserted by <code>pnpm db:seed</code>.
        </p>
      ) : null}

      {sku ? (
        <section className="panel">
          <p className="muted">
            Product <code>{sku.product_code}</code>
            {sku.colour_no === null ? " · single colour" : ` · colour ${sku.colour_no}`}
            {sku.is_legacy_code ? " · legacy code" : ""}
            {" · "}
            <Link href={`/stock/skus/${sku.sku_id}`}>Stock</Link>
          </p>
          <form className="form-grid" action={updateSkuAction}>
            <CsrfField />
            <input type="hidden" name="sku_id" value={sku.sku_id} />
            <p>
              <label htmlFor="product_name">Product name</label>
              <input id="product_name" name="product_name" defaultValue={sku.product_name ?? ""} />
            </p>
            <p>
              <label htmlFor="selling_price">Selling price (PKR)</label>
              <input
                id="selling_price"
                name="selling_price"
                inputMode="decimal"
                defaultValue={sku.selling_price ?? ""}
              />
            </p>
            {includeCost ? (
              <p>
                <label htmlFor="unit_cost">New cost (PKR)</label>
                <input id="unit_cost" name="unit_cost" inputMode="decimal" placeholder={sku.unit_cost ?? ""} />
              </p>
            ) : (
              <p className="muted">Cost is not on this page. Only the Owner can see or set it.</p>
            )}
            {includeCost ? (
              <p className="muted">Current cost {sku.unit_cost ? formatPkr(sku.unit_cost) : "is not set"}.</p>
            ) : null}
            <p>
              <label htmlFor="barcode">Barcode</label>
              <input id="barcode" name="barcode" defaultValue={sku.barcode ?? ""} />
            </p>
            <p>
              <label htmlFor="notes">Notes</label>
              <input id="notes" name="notes" defaultValue={sku.notes ?? ""} />
            </p>
            <p>
              <label htmlFor="status">Status</label>
              <select id="status" name="status" defaultValue={sku.sku_status}>
                <option value="active">Active</option>
                <option value="discontinued">Discontinued</option>
              </select>
            </p>
            <p className="form-actions">
              <button type="submit">Save changes</button>
            </p>
          </form>
        </section>
      ) : null}
    </div>
  );
}
