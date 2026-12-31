import Link from "next/link";
import { createExchange, createExtraOrder } from "@/app/orders/actions";
import { CsrfField } from "@/components/csrf-field";
import { safeDbError } from "@/lib/db";
import { STAFF_EXCHANGE_REASONS, exchangeReasonLabel, normalizeOrderNoInput } from "@/lib/exchange-format";
import {
  listExchangeSkuOptions,
  loadOriginalOrderChoice,
  type ExchangeSkuOption,
  type OriginalOrderChoice,
} from "@/lib/exchanges";
import { formatPkr } from "@/lib/format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Exchange" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function ExchangePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const originalRaw = one(params.original);
  const originalNo = normalizeOrderNoInput(originalRaw) ?? originalRaw;

  let skus: ExchangeSkuOption[] = [];
  let original: OriginalOrderChoice | null = null;
  let loadError: string | null = null;
  try {
    skus = await listExchangeSkuOptions();
    if (originalNo) original = await loadOriginalOrderChoice(originalNo);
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
        <h1>Exchange</h1>
        <p className="lede">
          Pick the original order, the item coming back, and the replacement going out. The price
          difference is replacement value minus the returned item. Staff can change those prices.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <form className="filters" method="get" action="/orders/exchange">
          <label>
            Original order
            <input name="original" defaultValue={originalRaw} placeholder="#11126 or M-9001" autoComplete="off" />
          </label>
          <button type="submit">Load order</button>
        </form>
      </section>

      {originalRaw && !original ? <p className="error">Original order was not found.</p> : null}

      {original ? (
        <>
          <section className="panel">
            <h2>
              Exchange for <code>{original.order_no}</code>
              {original.customer_name ? ` · ${original.customer_name}` : ""}
            </h2>
            <form className="form-grid" action={createExchange}>
              <CsrfField />
              <input type="hidden" name="original_order_no" value={original.order_no} />
              <fieldset>
                <legend>Item coming back</legend>
                {original.lines.map((line) => (
                  <div key={line.id}>
                    <label className="choice">
                      <input type="checkbox" name="return_line_id" value={line.id} defaultChecked={original.lines.length === 1} />
                      {line.sku_code ?? line.sku_text_raw ?? "Item"} · qty {line.qty} · paid {formatPkr(line.unit_price)}
                    </label>
                    <label>
                      Returned qty
                      <input name={`return_qty_${line.id}`} inputMode="numeric" defaultValue={String(line.qty)} />
                    </label>
                    <label>
                      Price used for the returned item
                      <input name={`return_price_${line.id}`} inputMode="decimal" defaultValue={line.unit_price} />
                    </label>
                  </div>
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
                Replacement price
                <input name="replacement_price" inputMode="decimal" required />
              </label>
              <label>
                Courier charges collected
                <input name="courier_charge" inputMode="decimal" defaultValue="0" />
              </label>
              <fieldset>
                <legend>Reason</legend>
                {STAFF_EXCHANGE_REASONS.map((reason) => (
                  <label className="choice" key={reason}>
                    <input type="radio" name="exchange_reason" value={reason} required defaultChecked={reason === "customer_choice"} />
                    {exchangeReasonLabel(reason)}
                  </label>
                ))}
              </fieldset>
              <label>
                Payment
                <select name="payment_mode" defaultValue="cod">
                  <option value="cod">COD</option>
                  <option value="bank_prepaid">Bank prepaid</option>
                </select>
              </label>
              <p className="muted">
                Customer choice: a dearer replacement collects the difference plus courier charges.
                A cheaper replacement records the amount owed back. Our mistake collects nothing.
                The difference is calculated when you save.
              </p>
              <label>
                Note
                <input name="notes" autoComplete="off" />
              </label>
              <button type="submit">Save exchange</button>
            </form>
          </section>

          <section className="panel">
            <h2>Extra items as a separate order</h2>
            <p className="muted">
              Extra items are a normal new order for the same customer, not part of the exchange.
              If both travel together, confirm both orders and book one parcel for the selected
              orders on Dispatch.{" "}
              {original.ship_phone ? (
                <Link href={`/orders/new?phone=${encodeURIComponent(original.ship_phone)}`}>
                  Open New order for this customer
                </Link>
              ) : null}
            </p>
            <form className="form-grid" action={createExtraOrder}>
              <CsrfField />
              <input type="hidden" name="original_order_no" value={original.order_no} />
              <label>
                SKU
                <select name="sku_id" required defaultValue="">
                  <option value="">Pick a SKU</option>
                  {skus.map((sku) => (
                    <option key={sku.id} value={sku.id}>
                      {sku.sku_code}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Qty
                <input name="qty" inputMode="numeric" defaultValue="1" />
              </label>
              <label>
                Price
                <input name="unit_price" inputMode="decimal" required />
              </label>
              <label>
                Payment
                <select name="payment_mode" defaultValue="cod">
                  <option value="cod">COD</option>
                  <option value="bank_prepaid">Bank prepaid</option>
                </select>
              </label>
              <button type="submit">Save separate order</button>
            </form>
          </section>
        </>
      ) : null}
    </div>
  );
}
