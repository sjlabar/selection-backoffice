import Link from "next/link";
import { createSkuAction } from "@/app/products/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError, withTransaction } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { listProductChoices } from "@/lib/sku-master";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Add SKU" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewSkuPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const session = await getSession().catch(() => null);
  const includeCost = session ? hasPermission(session.roles, "view_cost_and_profit") : false;

  let products: { product_code: string; name: string | null }[] = [];
  let loadError: string | null = null;
  try {
    products = await withTransaction((client) => listProductChoices(client));
  } catch (err) {
    loadError = safeDbError(err);
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/products">Products</Link>
      </p>
      <header>
        <p className="eyebrow">Products</p>
        <h1>Add a SKU</h1>
        <p className="lede">
          Type a new SEL- code to create a product, or add a colour such as SEL-9010A-2 to a product
          that already exists. Existing S##- codes stay valid and are not created here. Saving a SKU
          posts no stock.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <form className="form-grid" action={createSkuAction}>
          <CsrfField />
          <p>
            <label htmlFor="sku_code">SKU code</label>
            <input id="sku_code" name="sku_code" required autoComplete="off" placeholder="SEL-9010A or SEL-9010A-2" />
          </p>
          <p className="muted">
            Product is the code including the letter. The trailing number is the colour. No number
            means a single colour.
          </p>
          {products.length > 0 ? (
            <p className="muted">
              {products.length} products already stored. To add a colour, use that product code and
              the next colour number.
            </p>
          ) : null}
          <p>
            <label htmlFor="product_name">Product name</label>
            <input id="product_name" name="product_name" />
          </p>
          <p>
            <label htmlFor="selling_price">Selling price (PKR)</label>
            <input id="selling_price" name="selling_price" inputMode="decimal" />
          </p>
          {includeCost ? (
            <p>
              <label htmlFor="unit_cost">Cost (PKR)</label>
              <input id="unit_cost" name="unit_cost" inputMode="decimal" />
            </p>
          ) : (
            <p className="muted">Cost is not on this form. Only the Owner can set it.</p>
          )}
          <p>
            <label htmlFor="barcode">Barcode</label>
            <input id="barcode" name="barcode" />
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit">Save SKU</button>
            <Link href="/products">Cancel</Link>
          </p>
        </form>
      </section>
    </div>
  );
}
