import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { getSkuStock, listMovements, type MovementRow, type SkuStockDetail } from "@/lib/stock";
import { formatQty, movementLabel } from "@/lib/stock-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Stock movements" };

function sourceLabel(row: MovementRow): string {
  if (row.order_no) return row.order_no;
  if (row.source_ref) return row.source_ref;
  return row.source_key;
}

export default async function SkuStockPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let sku: SkuStockDetail | null = null;
  let movements: MovementRow[] = [];
  let error: string | null = null;

  const session = await getSession().catch(() => null);
  const includeCost = session ? hasPermission(session.roles, "view_cost_and_profit") : false;

  try {
    sku = await getSkuStock(id, includeCost);
    if (sku) movements = await listMovements(id);
  } catch (err) {
    error = safeDbError(err);
  }

  if (!error && !sku) notFound();

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/stock">Stock</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">Stock</p>
          <h1>
            <code>{sku?.sku_code ?? "SKU"}</code>
          </h1>
          <p className="lede">
            {sku?.product_name ?? sku?.product_code} · sellable {sku?.qty_sellable ?? "—"} · open
            demand {sku?.qty_open_demand ?? "—"} · available {sku?.qty_available ?? "—"}
          </p>
        </div>
        {sku ? (
          <p className="muted">
            <Link href={`/stock/adjustments?sku=${sku.sku_id}`}>New adjustment</Link>
            {session && hasPermission(session.roles, "edit_products") ? (
              <>
                {" · "}
                <Link href={`/products/skus/${sku.sku_id}`}>Edit SKU</Link>
              </>
            ) : null}
          </p>
        ) : null}
      </header>

      {error ? <p className="error">{error}</p> : null}

      {sku && isExampleText(sku.notes) ? (
        <p className="banner">
          <strong>Example data.</strong> This SKU was inserted by <code>pnpm db:seed</code>.
        </p>
      ) : null}

      {sku ? (
        <section className="panel">
          <h2>On hand by location</h2>
          {sku.locations.length === 0 ? (
            <p className="muted">No counting movements yet. On hand is 0.</p>
          ) : (
            <ul className="roles">
              {sku.locations.map((location) => (
                <li key={location.code}>
                  {location.name} ({location.code}): {location.qty_on_hand}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <section className="panel">
        <h2>Movements</h2>
        <p className="muted">
          Append-only. A pending adjustment is listed here and does not count until it is approved.
          {includeCost
            ? `SKU cost ${sku?.unit_cost ? formatPkr(sku.unit_cost) : "is not set"}.`
            : "Cost is not on this page. Only the Owner sees SKU cost."}
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Type</th>
                <th>Location</th>
                <th>Qty</th>
                <th>Source</th>
                <th>By</th>
              </tr>
            </thead>
            <tbody>
              {movements.length === 0 ? (
                <tr>
                  <td colSpan={6}>No movements.</td>
                </tr>
              ) : (
                movements.map((row) => (
                  <tr key={row.id}>
                    <td>{formatPktDateTime(row.occurred_at)}</td>
                    <td>
                      {movementLabel(row.movement_type)}
                      {row.approval_status && row.approval_status !== "approved" ? (
                        <span className="badge warn"> {row.approval_status}</span>
                      ) : null}
                      {row.negative_override ? <span className="badge warn"> override</span> : null}
                    </td>
                    <td>{row.location_code}</td>
                    <td className={row.qty < 0 ? "qty-out" : undefined}>{formatQty(row.qty)}</td>
                    <td>{sourceLabel(row)}</td>
                    <td>{row.created_by ?? "—"}</td>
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
