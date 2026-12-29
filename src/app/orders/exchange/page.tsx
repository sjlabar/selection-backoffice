import Link from "next/link";
import { createExchange } from "@/app/orders/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError } from "@/lib/db";
import { STAFF_EXCHANGE_TYPES, exchangeTypeHelp, exchangeTypeLabel } from "@/lib/exchange-format";
import { listExchangeSkuOptions, type ExchangeSkuOption } from "@/lib/exchanges";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "New exchange" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewExchangePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const original = one(params.original);

  let skus: ExchangeSkuOption[] = [];
  let loadError: string | null = null;
  try {
    skus = await listExchangeSkuOptions();
  } catch (err) {
    loadError = safeDbError(err);
  }

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href="/orders">
          Orders
        </Link>
      </p>
      <header>
        <p className="eyebrow">Orders</p>
        <h1>New exchange</h1>
        <p className="lede">
          Link the original order, pick the type, and enter the amount the customer pays. The
          exchanged piece is not a new sale. A general manual order screen is still a later step.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <form className="form-grid" action={createExchange}>
          <CsrfField />
          <label>
            Original order
            <input
              name="original_order_no"
              defaultValue={original}
              placeholder="#11126 or M-9001"
              autoComplete="off"
              required
            />
          </label>
          <fieldset>
            <legend>Exchange type</legend>
            {STAFF_EXCHANGE_TYPES.map((type) => (
              <label className="choice" key={type}>
                <input type="radio" name="exchange_type" value={type} required defaultChecked={type === "customer_choice"} />
                {exchangeTypeLabel(type)}
                <span className="muted"> {exchangeTypeHelp(type)}</span>
              </label>
            ))}
          </fieldset>
          <label>
            Replacement SKU
            <select name="replacement_sku_id" required defaultValue="">
              <option value="">Pick a SKU</option>
              {skus.map((sku) => (
                <option key={sku.id} value={sku.id}>
                  {sku.sku_code}
                  {sku.name ? ` · ${sku.name}` : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Replacement qty
            <input name="replacement_qty" inputMode="numeric" defaultValue="1" />
          </label>
          <label>
            Payment
            <select name="payment_mode" defaultValue="cod">
              <option value="cod">COD</option>
              <option value="bank_prepaid">Bank prepaid</option>
            </select>
          </label>
          <label>
            Amount the customer pays
            <input name="sale_amount" inputMode="decimal" placeholder="Courier charges, difference, or new items" />
          </label>
          <p className="muted">
            Type 4 is saved at 0. For an exchange plus new items, fill one or two extra SKUs and
            their prices. The amount can be the total of those new items.
          </p>
          <label>
            New item 1 SKU
            <select name="added_sku_1" defaultValue="">
              <option value="">None</option>
              {skus.map((sku) => (
                <option key={sku.id} value={sku.id}>
                  {sku.sku_code}
                </option>
              ))}
            </select>
          </label>
          <label>
            New item 1 qty
            <input name="added_qty_1" inputMode="numeric" defaultValue="1" />
          </label>
          <label>
            New item 1 price
            <input name="added_price_1" inputMode="decimal" />
          </label>
          <label>
            New item 2 SKU
            <select name="added_sku_2" defaultValue="">
              <option value="">None</option>
              {skus.map((sku) => (
                <option key={sku.id} value={sku.id}>
                  {sku.sku_code}
                </option>
              ))}
            </select>
          </label>
          <label>
            New item 2 qty
            <input name="added_qty_2" inputMode="numeric" defaultValue="1" />
          </label>
          <label>
            New item 2 price
            <input name="added_price_2" inputMode="decimal" />
          </label>
          <label>
            Note
            <input name="notes" autoComplete="off" />
          </label>
          <button type="submit">Save exchange</button>
        </form>
      </section>
    </div>
  );
}
