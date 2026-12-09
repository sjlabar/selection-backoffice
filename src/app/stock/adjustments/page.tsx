import Link from "next/link";
import { decideAdjustment, requestAdjustment } from "@/app/stock/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { formatQty } from "@/lib/stock-format";
import {
  listDecidedAdjustments,
  listLocations,
  listPendingAdjustments,
  listSkuOptions,
  type DecidedAdjustment,
  type LocationOption,
  type PendingAdjustment,
  type SkuOption,
} from "@/lib/stock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Stock adjustments" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function AdjustmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);
  const presetSku = one(params.sku);

  let skus: SkuOption[] = [];
  let locations: LocationOption[] = [];
  let pending: PendingAdjustment[] = [];
  let decided: DecidedAdjustment[] = [];
  let loadError: string | null = null;

  try {
    [skus, locations, pending, decided] = await Promise.all([
      listSkuOptions(),
      listLocations(),
      listPendingAdjustments(),
      listDecidedAdjustments(),
    ]);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const examplePending = pending.filter((row) => isExampleText(row.notes) || isExampleText(row.reason));

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/stock">Stock</Link>
      </p>
      <header>
        <p className="eyebrow">Stock</p>
        <h1>Adjustments</h1>
        <p className="lede">
          A count correction stays pending until a manager or the owner approves it. Pending and
          rejected rows do not change stock. The approver has to be a different person, unless they
          are the owner. An approval that would take stock below zero needs the override tick.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {examplePending.length > 0 ? (
        <p className="banner">
          <strong>Example data.</strong> The pending row from <code>pnpm db:seed</code> is not a real
          count. Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>Request</h2>
        <form className="form-grid" action={requestAdjustment}>
          <label>
            SKU
            <select name="sku_id" defaultValue={isOrderId(presetSku) ? presetSku : ""}>
              <option value="">Pick a SKU</option>
              {skus.map((sku) => (
                <option key={sku.id} value={sku.id}>
                  {sku.sku_code}
                  {sku.product_name ? ` · ${sku.product_name}` : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Location
            <select name="location_id" defaultValue={locations.find((row) => row.code === "WH")?.id ?? ""}>
              {locations.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.code} · {location.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Quantity
            <input name="qty" inputMode="numeric" placeholder="+2 or -1" autoComplete="off" />
          </label>
          <label>
            Reason
            <input name="reason" autoComplete="off" placeholder="Required" />
          </label>
          <div className="form-actions">
            <button type="submit">Submit for approval</button>
          </div>
        </form>
        <p className="muted">
          Sign-in is not built. The request is stored as the warehouse placeholder.
        </p>
      </section>

      <section className="panel">
        <h2>Pending</h2>
        {pending.length === 0 ? (
          <p className="muted">Nothing is waiting.</p>
        ) : (
          <div className="stack">
            {pending.map((row) => {
              const wouldGoNegative = row.qty < 0 && row.qty_on_hand + row.qty < 0;
              return (
                <form key={row.id} className="form-grid" action={decideAdjustment}>
                  <input type="hidden" name="movement_id" value={row.id} />
                  <p>
                    <Link href={`/stock/skus/${row.sku_id}`}>
                      <code>{row.sku_code}</code>
                    </Link>{" "}
                    · {row.location_code} · <strong>{formatQty(row.qty)}</strong>
                    {isExampleText(row.notes) || isExampleText(row.reason) ? (
                      <span className="badge warn"> Example</span>
                    ) : null}
                  </p>
                  <p className="muted">
                    {row.reason} · on hand {row.qty_on_hand} · requested{" "}
                    {formatPktDateTime(row.occurred_at)}
                    {row.requested_by ? ` by ${row.requested_by}` : ""}
                  </p>
                  {wouldGoNegative ? (
                    <p className="error">
                      Approving this would take stock below 0. Tick the override, or reject it.
                    </p>
                  ) : null}
                  <label className="choice">
                    <input type="checkbox" name="negative_override" value="1" />
                    Allow stock below 0
                  </label>
                  <fieldset>
                    <legend>Decide as</legend>
                    <label className="choice">
                      <input type="radio" name="as_role" value="manager" defaultChecked />
                      Manager placeholder
                    </label>
                    <label className="choice">
                      <input type="radio" name="as_role" value="owner" />
                      Owner placeholder
                    </label>
                  </fieldset>
                  <div className="form-actions">
                    <button type="submit" name="decision" value="approved">
                      Approve
                    </button>
                    <button type="submit" name="decision" value="rejected">
                      Reject
                    </button>
                  </div>
                </form>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel">
        <h2>Decided</h2>
        {decided.length === 0 ? (
          <p className="muted">No approved or rejected adjustments yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Location</th>
                  <th>Qty</th>
                  <th>Status</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {decided.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.sku_code}</code>
                    </td>
                    <td>{row.location_code}</td>
                    <td className={row.qty < 0 ? "qty-out" : undefined}>{formatQty(row.qty)}</td>
                    <td>
                      {row.approval_status}
                      {row.negative_override ? " · override" : ""}
                    </td>
                    <td>{row.approved_at ? formatPktDateTime(row.approved_at) : "—"}</td>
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
