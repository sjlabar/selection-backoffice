import Link from "next/link";
import { notFound } from "next/navigation";
import { approveCount, saveCountLine, submitCount } from "@/app/stock/counts/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, isExampleText } from "@/lib/format";
import { isOrderId } from "@/lib/order-format";
import { listLocations, listSkuOptions, type LocationOption, type SkuOption } from "@/lib/stock";
import { formatQty } from "@/lib/stock-format";
import { getCountSession, listCountLines, type CountLineRow, type CountSessionDetail } from "@/lib/stock-counts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Opening count" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function statusLabel(status: string): string {
  if (status === "draft") return "Draft";
  if (status === "submitted") return "Submitted";
  if (status === "approved") return "Approved";
  return status;
}

function dispositionLabel(line: CountLineRow): string {
  if (line.disposition === "opening") return "Opening, after approval";
  if (line.disposition === "adjustment") return "Difference, adjustment approval";
  if (line.disposition === "matched") return "Matches on hand";
  if (line.issue) return line.issue.replaceAll("_", " ");
  return line.disposition;
}

export default async function OpeningCountPage({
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
  const errorParam = one(query.error);

  let session: CountSessionDetail | null = null;
  let lines: CountLineRow[] = [];
  let locations: LocationOption[] = [];
  let skus: SkuOption[] = [];
  let loadError: string | null = null;

  try {
    session = await getCountSession(id);
    if (session) {
      [lines, locations, skus] = await Promise.all([listCountLines(id), listLocations(), listSkuOptions()]);
    }
  } catch (err) {
    loadError = safeDbError(err);
  }

  if (!loadError && !session) notFound();

  const example = session ? isExampleText(session.source_name) || isExampleText(session.notes) : false;
  const adjustments = lines.filter((line) => line.disposition === "adjustment");

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/stock/counts">Opening counts</Link>
      </p>
      <header>
        <p className="eyebrow">Stock</p>
        <h1>
          {session?.source_name ?? "Count"}{" "}
          <span className="badge">{statusLabel(session?.status ?? "")}</span>
        </h1>
        <p className="lede">
          Draft and submitted lines do not change stock. Approval posts one opening balance per SKU
          and location. If that pair already has movements, the difference goes to adjustment
          approval instead of a second opening.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {errorParam ? <p className="error">{errorParam}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {example ? (
        <p className="banner">
          <strong>Example data.</strong> This count is marked EXAMPLE. It is not a real warehouse
          count. Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      {session ? (
        <section className="panel">
          <h2>Session</h2>
          <dl className="kv">
            <dt>Snapshot</dt>
            <dd>{formatPktDateTime(session.snapshot_taken_at)}</dd>
            <dt>Submitted</dt>
            <dd>{session.submitted_at ? formatPktDateTime(session.submitted_at) : "—"}</dd>
            <dt>Approved</dt>
            <dd>{session.approved_at ? formatPktDateTime(session.approved_at) : "—"}</dd>
          </dl>
          {session.notes ? <p>{session.notes}</p> : null}
        </section>
      ) : null}

      {session?.status === "draft" ? (
        <section className="panel">
          <h2>Add a line</h2>
          <form className="form-grid" action={saveCountLine}>
            <input type="hidden" name="session_id" value={id} />
            <label>
              SKU
              <input name="sku_text" list="sku-codes" autoComplete="off" placeholder="Search or type a SKU" />
              <datalist id="sku-codes">
                {skus.map((sku) => (
                  <option key={sku.id} value={sku.sku_code}>
                    {sku.product_name ?? sku.sku_code}
                  </option>
                ))}
              </datalist>
            </label>
            <label>
              Location
              <select name="location_code" defaultValue="WH">
                {locations.map((location) => (
                  <option key={location.id} value={location.code}>
                    {location.code} · {location.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Counted quantity
              <input name="qty" autoComplete="off" placeholder="Pieces counted" />
            </label>
            <div className="form-actions">
              <button type="submit">Save draft line</button>
            </div>
          </form>
          <p className="muted">
            Unknown SKU text, a blank, zero, negative, or non-number quantity, and a repeated SKU at
            the same location stay on the count as review lines. No SKU is created. Stock does not
            change.
          </p>
        </section>
      ) : null}

      <section className="panel">
        <h2>Lines</h2>
        {adjustments.length > 0 ? (
          <p className="muted">
            {adjustments.length} {adjustments.length === 1 ? "line already has" : "lines already have"}{" "}
            stock movements. Approval will request an adjustment for the difference. It will not post
            a second opening balance.
          </p>
        ) : null}
        {lines.length === 0 ? (
          <p className="muted">No lines yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Location</th>
                  <th>Counted</th>
                  <th>On hand</th>
                  <th>Difference</th>
                  <th>What approval does</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={line.id}>
                    <td>
                      {line.sku_id ? (
                        <Link href={`/stock/skus/${line.sku_id}`}>
                          <code>{line.sku_code ?? line.sku_text}</code>
                        </Link>
                      ) : (
                        <code>{line.sku_text}</code>
                      )}
                    </td>
                    <td>{line.location_code ?? line.location_text}</td>
                    <td>{line.qty_text === "" || line.qty_text === null ? "blank" : line.qty_text}</td>
                    <td>{line.on_hand_qty === null ? "—" : line.on_hand_qty}</td>
                    <td className={line.difference_qty !== null && line.difference_qty < 0 ? "qty-out" : undefined}>
                      {line.difference_qty === null ? "—" : formatQty(line.difference_qty)}
                    </td>
                    <td>
                      {dispositionLabel(line)}
                      {line.note ? <div className="muted">{line.note}</div> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {session?.status === "draft" ? (
        <section className="panel">
          <h2>Submit</h2>
          <p className="muted">
            Submitting sends unknown text, bad quantities, duplicates, and active SKUs with no line
            at a counted location to opening review. Stock stays as it is.
          </p>
          <form action={submitCount}>
            <input type="hidden" name="session_id" value={id} />
            <button type="submit">Submit count</button>
          </form>
        </section>
      ) : null}

      {session?.status === "submitted" ? (
        <section className="panel">
          <h2>Approve</h2>
          <p className="muted">
            Sign-in is not built. Approval is the manager or the owner placeholder, and it has to be
            a different person from whoever submitted, unless they are the owner.
          </p>
          <form className="form-grid" action={approveCount}>
            <input type="hidden" name="session_id" value={id} />
            <fieldset>
              <legend>Approve as</legend>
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
              <button type="submit">Approve and post opening stock</button>
            </div>
          </form>
          <p className="muted">
            Differences wait on <Link href="/stock/adjustments">Adjustments</Link>. Shopify stock
            sync stays off while opening-review rows are open.
          </p>
        </section>
      ) : null}

      {session?.status === "approved" ? (
        <p className="muted">
          This count is approved. Opening balances use source key <code>opening:count:{id}</code>. A
          second approval does not post them again. Pending differences are on{" "}
          <Link href="/stock/adjustments">Adjustments</Link>.
        </p>
      ) : null}
    </div>
  );
}
