"use client";

import { useMemo, useState } from "react";
import {
  MANUAL_ORDER_CHANNELS,
  computedCod,
  lineTotal,
  lowStockMessage,
  moneyNumber,
  orderSaleAmount,
} from "@/lib/order-desk-format";
import { channelLabel } from "@/lib/order-format";
import type { PickerSku } from "@/lib/order-desk-format";

type LineState = {
  key: string;
  skuId: string;
  qty: string;
  price: string;
  discount: string;
};

export type ManualOrderFormDefaults = {
  channel: string;
  phone: string;
  name: string;
  city: string;
  address: string;
  paymentMode: string;
  advance: string;
  discount: string;
  notes: string;
  externalRef: string;
  lines: { skuId: string; qty: string; price: string; discount: string }[];
};

function newKey(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function emptyLine(): LineState {
  return { key: newKey(), skuId: "", qty: "1", price: "", discount: "0" };
}

export function ManualOrderForm({
  action,
  csrfToken,
  submitKey,
  skus,
  defaults,
  customerHint,
  mode,
  orderId,
}: {
  action: (formData: FormData) => void | Promise<void>;
  csrfToken: string;
  submitKey: string;
  skus: PickerSku[];
  defaults: ManualOrderFormDefaults;
  customerHint: string | null;
  mode: "create" | "edit";
  orderId?: string;
}) {
  const [channel, setChannel] = useState(defaults.channel);
  const [paymentMode, setPaymentMode] = useState(defaults.paymentMode || "cod");
  const [advance, setAdvance] = useState(defaults.advance || "0");
  const [discount, setDiscount] = useState(defaults.discount || "0");
  const [search, setSearch] = useState("");
  const [productCode, setProductCode] = useState("");
  const [colourSkuId, setColourSkuId] = useState("");
  const [lines, setLines] = useState<LineState[]>(
    defaults.lines.length > 0
      ? defaults.lines.map((line) => ({ ...line, key: newKey() }))
      : [emptyLine()],
  );
  const [pendingConfirm, setPendingConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const skuById = useMemo(() => new Map(skus.map((sku) => [sku.id, sku])), [skus]);
  const products = useMemo(() => {
    const seen = new Map<string, string>();
    for (const sku of skus) {
      if (!seen.has(sku.product_code)) {
        seen.set(sku.product_code, sku.product_name ?? sku.product_code);
      }
    }
    return [...seen.entries()];
  }, [skus]);

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    if (!q) return skus.slice(0, 40);
    return skus
      .filter(
        (sku) =>
          sku.sku_code.includes(q) ||
          sku.product_code.includes(q) ||
          (sku.product_name ?? "").toUpperCase().includes(q),
      )
      .slice(0, 40);
  }, [search, skus]);

  const colours = skus.filter((sku) => sku.product_code === productCode);
  const sale = orderSaleAmount(
    lines
      .filter((line) => line.skuId)
      .map((line) => ({
        qty: Number(line.qty) || 0,
        unitPrice: line.price || "0",
        lineDiscount: line.discount || "0",
      })),
    discount || "0",
  );
  const cod = computedCod(sale, moneyNumber(advance || "0"), paymentMode);

  const warnings = lines.flatMap((line) => {
    const sku = skuById.get(line.skuId);
    const qty = Number(line.qty) || 0;
    if (!sku || qty <= 0) return [];
    const message = lowStockMessage(sku.sku_code, sku.qty_available, qty);
    return message ? [message] : [];
  });

  function addPickedSku(skuId: string) {
    const sku = skuById.get(skuId);
    if (!sku) return;
    setLines((current) => {
      const blank = current.findIndex((line) => !line.skuId);
      const next = { key: newKey(), skuId: sku.id, qty: "1", price: sku.selling_price ?? "", discount: "0" };
      if (blank >= 0) {
        return current.map((line, index) => (index === blank ? { ...next, key: line.key } : line));
      }
      return [...current, next];
    });
    setColourSkuId("");
  }

  return (
    <form
      className="stack"
      action={action}
      onSubmit={() => setSubmitting(true)}
    >
      <input type="hidden" name="csrf" value={csrfToken} />
      <input type="hidden" name="submit_key" value={submitKey} />
      {orderId ? <input type="hidden" name="order_id" value={orderId} /> : null}
      {mode === "create" ? <input type="hidden" name="confirm_anyway" value={pendingConfirm ? "1" : "0"} /> : null}

      <section className="panel">
        <h2>Customer</h2>
        <div className="form-grid">
          {mode === "create" ? (
            <label>
              Channel
              <select name="channel" value={channel} onChange={(event) => setChannel(event.target.value)} required>
                {MANUAL_ORDER_CHANNELS.map((value) => (
                  <option key={value} value={value}>
                    {channelLabel(value)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <input type="hidden" name="channel" value={channel} />
          )}
          <label>
            Message id
            <input name="external_ref" defaultValue={defaults.externalRef} autoComplete="off" />
          </label>
          <label>
            Customer phone
            <input name="phone" defaultValue={defaults.phone} placeholder="03XXXXXXXXX" required autoComplete="off" />
          </label>
          {customerHint ? <p className="muted">{customerHint}</p> : null}
          <label>
            Name
            <input name="name" defaultValue={defaults.name} required />
          </label>
          <label>
            City
            <input name="city" defaultValue={defaults.city} required />
          </label>
          <label>
            Address
            <input name="address" defaultValue={defaults.address} required />
          </label>
        </div>
      </section>

      <section className="panel">
        <h2>SKU picker</h2>
        <p className="muted">
          Pick a product, then a colour. The SKU is never typed. Old S##- codes stay in the list.
          New codes are created only in the product master, and only with the SEL- prefix.
        </p>
        <div className="form-grid">
          <label>
            Search SKU
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="SEL-1032B or S10-"
              autoComplete="off"
            />
          </label>
          <label>
            Product
            <select
              value={productCode}
              onChange={(event) => {
                setProductCode(event.target.value);
                const only = skus.filter((sku) => sku.product_code === event.target.value);
                setColourSkuId(only.length === 1 ? (only[0]?.id ?? "") : "");
              }}
            >
              <option value="">Pick a product</option>
              {products.map(([code, name]) => (
                <option key={code} value={code}>
                  {code} · {name}
                </option>
              ))}
            </select>
          </label>
          {productCode && colours.length > 1 ? (
            <label>
              Colour
              <select value={colourSkuId} onChange={(event) => setColourSkuId(event.target.value)}>
                <option value="">Pick a colour</option>
                {colours.map((sku) => (
                  <option key={sku.id} value={sku.id}>
                    {sku.colour_no ?? "—"} · {sku.sku_code} · available {sku.qty_available}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {colourSkuId ? (
            <p>
              SKU: <code>{skuById.get(colourSkuId)?.sku_code}</code>
              {" · "}
              Available: {skuById.get(colourSkuId)?.qty_available ?? "—"}
            </p>
          ) : null}
          <div className="form-actions">
            <button
              type="button"
              disabled={!colourSkuId}
              onClick={() => addPickedSku(colourSkuId)}
            >
              Add line
            </button>
          </div>
          {search.trim() ? (
            <ul className="choice-list">
              {filtered.map((sku) => (
                <li key={sku.id}>
                  <button type="button" onClick={() => addPickedSku(sku.id)}>
                    {sku.sku_code}
                    {sku.is_legacy_code ? " · old code" : ""} · available {sku.qty_available}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </section>

      <section>
        <h2>Lines</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Qty</th>
                <th>Price</th>
                <th>Discount</th>
                <th>Line total</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => {
                const sku = skuById.get(line.skuId);
                const qty = Number(line.qty) || 0;
                return (
                  <tr key={line.key}>
                    <td>
                      <input type="hidden" name="sku_id" value={line.skuId} />
                      {sku ? (
                        <>
                          <code>{sku.sku_code}</code>
                          <div className="muted">Available {sku.qty_available}</div>
                        </>
                      ) : (
                        "Pick a SKU"
                      )}
                    </td>
                    <td>
                      <input
                        name="qty"
                        value={line.qty}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index ? { ...row, qty: event.target.value } : row,
                            ),
                          )
                        }
                        inputMode="numeric"
                        required
                      />
                    </td>
                    <td>
                      <input
                        name="unit_price"
                        value={line.price}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index ? { ...row, price: event.target.value } : row,
                            ),
                          )
                        }
                        inputMode="decimal"
                        required
                      />
                    </td>
                    <td>
                      <input
                        name="line_discount"
                        value={line.discount}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index ? { ...row, discount: event.target.value } : row,
                            ),
                          )
                        }
                        inputMode="decimal"
                      />
                    </td>
                    <td>{lineTotal(qty, line.price || "0", line.discount || "0").toFixed(2)}</td>
                    <td>
                      <button
                        type="button"
                        onClick={() => setLines((current) => current.filter((_, rowIndex) => rowIndex !== index))}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <h2>Payment</h2>
        <div className="form-grid">
          <label>
            Payment mode
            <select
              name="payment_mode"
              value={paymentMode}
              onChange={(event) => setPaymentMode(event.target.value)}
            >
              <option value="cod">COD</option>
              <option value="bank_prepaid">Bank prepaid</option>
            </select>
          </label>
          <label>
            Advance
            <input name="advance" value={advance} onChange={(event) => setAdvance(event.target.value)} />
          </label>
          <label>
            Discount
            <input name="discount" value={discount} onChange={(event) => setDiscount(event.target.value)} />
          </label>
          <p>
            Sale {sale.toFixed(2)} · COD (computed) {cod.toFixed(2)}
          </p>
          <p className="muted">
            COD is sale minus advance for COD, and zero for bank prepaid. There is no separate
            delivery-charge column; a delivery charge can sit in the line price or the note.
          </p>
          <label>
            Note
            <input name="notes" defaultValue={defaults.notes} />
          </label>
        </div>
      </section>

      {warnings.length > 0 ? (
        <div className="banner">
          <strong>Low stock.</strong> Confirming does not deduct stock. Dispatch still blocks a
          negative quantity.
          <ul>
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="form-actions">
        {mode === "create" ? (
          <>
            <button type="submit" name="save_as" value="placed" disabled={submitting}>
              Save as Placed
            </button>
            {warnings.length > 0 && !pendingConfirm ? (
              <>
                <button type="button" onClick={() => setPendingConfirm(true)}>
                  Save & Confirm
                </button>
                <span className="muted">Change qty, or keep as Placed.</span>
              </>
            ) : (
              <button type="submit" name="save_as" value="confirmed" disabled={submitting}>
                {warnings.length > 0 ? "Confirm anyway" : "Save & Confirm"}
              </button>
            )}
          </>
        ) : (
          <button type="submit" disabled={submitting}>
            Save correction
          </button>
        )}
      </div>
    </form>
  );
}
