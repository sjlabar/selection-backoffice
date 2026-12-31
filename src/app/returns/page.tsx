import { closeNotFound, findOrder, saveReceipt, scanCn, startBatch } from "@/app/returns/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime } from "@/lib/format";
import { isOrderId, statusLabel } from "@/lib/order-format";
import {
  getReturnDraft,
  latestOpenBatch,
  listCnMatches,
  listOpenNotFound,
  listPendingReturns,
  type NotFoundScan,
  type PendingReturn,
  type ReturnDraft,
} from "@/lib/returns";
import {
  agingBucket,
  notFoundReasonLabel,
  RETURN_KINDS,
  RETURN_REASONS,
  returnKindLabel,
  returnReasonLabel,
} from "@/lib/returns-format";

import { CsrfField } from "@/components/csrf-field";
import { replacementNoForOriginalOrders } from "@/lib/exchanges";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Returns" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function orderNumbers(draft: ReturnDraft): string {
  return [...new Set(draft.lines.map((line) => line.order_no))].join(", ");
}

export default async function ReturnsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = one(params.notice);
  const error = one(params.error);
  const result = one(params.result);
  const cn = one(params.cn);
  const shipmentId = one(params.shipment);
  const orderId = one(params.order);
  const scanId = one(params.scan);
  const linkId = one(params.link);

  let loadError: string | null = null;
  let batchNo: string | null = null;
  let draft: ReturnDraft | null = null;
  let matches: Awaited<ReturnType<typeof listCnMatches>> = [];
  let pending: PendingReturn[] = [];
  let notFound: NotFoundScan[] = [];
  let linkedReplacementNo = "";

  try {
    const batch = await latestOpenBatch();
    batchNo = batch?.batch_no ?? null;
    pending = await listPendingReturns();
    notFound = await listOpenNotFound();
    if (result === "choose" && cn) matches = await listCnMatches(cn);
    if (isOrderId(shipmentId)) {
      draft = await getReturnDraft({ shipmentId });
    } else if (isOrderId(orderId)) {
      draft = await getReturnDraft({ orderId });
    }
    if (draft) {
      const orderIds = [...new Set(draft.lines.map((line) => line.order_id))];
      linkedReplacementNo = (await replacementNoForOriginalOrders(orderIds)) ?? "";
    }
  } catch (err) {
    loadError = safeDbError(err);
  }

  const showForm = draft && !draft.existing_receipt_no && !draft.blocked_reason;
  const example =
    (draft?.example ?? false) || pending.some((row) => row.example) || notFound.some((row) => row.example);

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Returns</p>
          <h1>Warehouse scan</h1>
          <p className="lede">
            Scan the CN. Sellable pieces go back to Warehouse. Damaged pieces go to Damaged and are
            not sellable. The order becomes Returned only when this receipt is saved. A courier
            return flag does not add stock.
          </p>
        </div>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Rows marked Example were inserted by <code>pnpm db:seed</code>.
          Remove them with <code>pnpm db:purge-example</code> before a real import.
        </p>
      ) : null}

      <section className="panel" id="scan">
        <div className="section-head">
          <h2>Scan CN</h2>
          <p className="muted">{batchNo ? `Batch ${batchNo}` : "A batch opens on the first scan."}</p>
        </div>
        <form className="form-grid" action={scanCn}>
          <CsrfField />
          <label>
            CN
            <input
              className="scan-input"
              name="cn"
              autoComplete="off"
              autoFocus={!showForm}
              placeholder="Scan or type the CN"
              defaultValue={result === "choose" || result === "invalid" ? cn : ""}
            />
          </label>
          <div className="form-actions">
            <button type="submit">Find parcel</button>
          </div>
        </form>
        <form action={startBatch} className="form-actions">
          <CsrfField />
          <button className="button-secondary" type="submit">
            New batch
          </button>
        </form>

        {result === "invalid" ? (
          <p className="result-bad">Invalid. CN incomplete{cn ? ` (${cn})` : ""}. It was not queued.</p>
        ) : null}
        {result === "not_found" ? (
          <p className="result-warn">
            Not found{cn ? ` (${cn})` : ""}. Saved to the not-found queue. Keep the parcel aside.
          </p>
        ) : null}
        {result === "choose" ? (
          <div className="stack">
            <p className="result-warn">
              This CN is on more than one courier. Pick the courier.
            </p>
            <ul className="choice-list">
              {matches.map((match) => (
                <li key={match.shipment_id}>
                  <form action={scanCn} className="inline-form">
                    <CsrfField />
                    <input type="hidden" name="cn" value={cn} />
                    <input type="hidden" name="courier_id" value={match.courier_id} />
                    <button type="submit">
                      {match.courier}
                      {match.order_nos ? ` · ${match.order_nos}` : ""}
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {draft?.existing_receipt_no ? (
          <p className="result-warn">
            Duplicate. Already received as <code>{draft.existing_receipt_no}</code>
            {draft.existing_batch_no ? ` in ${draft.existing_batch_no}` : ""}
            {draft.existing_received_at ? ` at ${formatPktDateTime(draft.existing_received_at)}` : ""}
            {draft.existing_received_by ? ` by ${draft.existing_received_by}` : ""}. No stock was added.
          </p>
        ) : null}
        {draft?.blocked_reason ? <p className="result-bad">{draft.blocked_reason}</p> : null}

        {showForm && draft ? (
          <form className="form-grid" action={saveReceipt}>
            <CsrfField />
            <p className="result-ok">
              OK {orderNumbers(draft)}
              {draft.courier ? ` · ${draft.courier}` : ""}
              {draft.cn ? ` · ${draft.cn}` : " · no CN"}
            </p>
            <input type="hidden" name="shipment_id" value={draft.shipment_id ?? ""} />
            <input type="hidden" name="order_id" value={draft.shipment_id ? "" : (draft.order_id ?? "")} />
            <input type="hidden" name="scan_id" value={isOrderId(scanId) ? scanId : ""} />
            <input type="hidden" name="link_id" value={isOrderId(linkId) ? linkId : ""} />
            <input type="hidden" name="raw_scan" value={cn || draft.cn || ""} />
            <div className="table-wrap">
              <table className="qty-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>SKU</th>
                    <th>Expected</th>
                    <th>Sellable</th>
                    <th>Damaged</th>
                    <th>Missing</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.lines.map((line) => (
                    <tr key={line.order_line_id}>
                      <td>
                        <code>{line.order_no}</code>
                        <span className="badge">{statusLabel(line.order_status)}</span>
                        {line.example ? <span className="badge warn">Example</span> : null}
                      </td>
                      <td>
                        {line.sku_code ? (
                          <code>{line.sku_code}</code>
                        ) : (
                          <span>
                            {line.sku_text_raw ?? "SKU missing"}
                            <span className="badge warn"> No stock until the SKU is known</span>
                          </span>
                        )}
                      </td>
                      <td>{line.qty}</td>
                      <td>
                        <input
                          name={`sellable_${line.order_line_id}`}
                          inputMode="numeric"
                          defaultValue={line.qty}
                          aria-label={`Sellable pieces for ${line.order_no}`}
                        />
                      </td>
                      <td>
                        <input
                          name={`damaged_${line.order_line_id}`}
                          inputMode="numeric"
                          defaultValue={0}
                          aria-label={`Damaged pieces for ${line.order_no}`}
                        />
                      </td>
                      <td>
                        <input
                          name={`missing_${line.order_line_id}`}
                          inputMode="numeric"
                          defaultValue={0}
                          aria-label={`Missing pieces for ${line.order_no}`}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <fieldset>
              <legend>Return kind</legend>
              {RETURN_KINDS.map((kind) => (
                <label className="choice" key={kind}>
                  <input
                    type="radio"
                    name="return_kind"
                    value={kind}
                    defaultChecked={linkedReplacementNo ? kind === "exchange" : kind === "courier_rto"}
                  />
                  {returnKindLabel(kind)}
                </label>
              ))}
            </fieldset>
            <label>
              Reason
              <select name="return_reason" defaultValue="unknown">
                {RETURN_REASONS.map((reason) => (
                  <option key={reason} value={reason}>
                    {returnReasonLabel(reason)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Note
              <input name="reason_note" autoComplete="off" />
            </label>
            <label>
              Replacement order
              <input
                name="replacement_order_no"
                autoComplete="off"
                placeholder="Required for an exchange"
                defaultValue={linkedReplacementNo}
              />
            </label>
            <p className="muted">
              Sellable plus damaged plus missing equals the pieces you are accounting for. A courier
              return has to account for every piece on the line. Damaged pieces go to DMG.
            </p>
            <button type="submit">Save receipt</button>
          </form>
        ) : null}

        <form className="form-grid" action={findOrder}>
          <CsrfField />
          <label>
            No CN — order number
            <input name="order_no" autoComplete="off" placeholder="#9002 or M-9001" />
          </label>
          <button type="submit">Find order</button>
        </form>
      </section>

      <section id="pending">
        <div className="section-head">
          <h2>Returned by courier, not received</h2>
          <p className="muted">{pending.length} parcel{pending.length === 1 ? "" : "s"}</p>
        </div>
        <p className="muted">
          The courier flag is set, or the shipment is returned, and there is no warehouse receipt.
          Aging is 0-3, 4-7, 8-14, and 15+ days.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>CN</th>
                <th>Courier</th>
                <th>Orders</th>
                <th>Days</th>
                <th>Bucket</th>
              </tr>
            </thead>
            <tbody>
              {pending.length === 0 ? (
                <tr>
                  <td colSpan={5}>Nothing is waiting.</td>
                </tr>
              ) : (
                pending.map((row) => (
                  <tr key={row.shipment_id}>
                    <td>{row.cn ? <code>{row.cn}</code> : "—"}</td>
                    <td>{row.courier ?? "—"}</td>
                    <td>
                      {row.order_nos || "—"}
                      {row.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.days ?? "—"}</td>
                    <td>{row.days === null ? "—" : agingBucket(row.days)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section id="not-found">
        <div className="section-head">
          <h2>Not-found queue</h2>
          <p className="muted">{notFound.length} open</p>
        </div>
        <p className="muted">
          A CN that matched no shipment stays open for follow-up. When the shipment exists, receive
          it. A typo can be linked to the right order. Scan error and Ignore close the row without
          stock.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>CN</th>
                <th>Courier</th>
                <th>Reason</th>
                <th>Days</th>
                <th>Follow up</th>
              </tr>
            </thead>
            <tbody>
              {notFound.length === 0 ? (
                <tr>
                  <td colSpan={5}>No open scans.</td>
                </tr>
              ) : (
                notFound.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.cn_norm}</code>
                      {row.example ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{row.courier ?? "—"}</td>
                    <td>{notFoundReasonLabel(row.reason)}</td>
                    <td>
                      {row.days_open}
                      <span className="badge">{agingBucket(row.days_open)}</span>
                    </td>
                    <td>
                      <div className="stack">
                        {row.shipment_exists_now ? (
                          <form action={scanCn} className="inline-form">
                            <CsrfField />
                            <input type="hidden" name="cn" value={row.cn_norm} />
                            <button type="submit">Receive this CN</button>
                          </form>
                        ) : (
                          <p className="muted">No shipment yet.</p>
                        )}
                        <form action={findOrder} className="inline-form">
                          <CsrfField />
                          <input type="hidden" name="link_id" value={row.id} />
                          <input name="order_no" aria-label={`Order for ${row.cn_norm}`} placeholder="Order #" />
                          <button type="submit">Link to order</button>
                        </form>
                        <form action={closeNotFound} className="inline-form">
                          <CsrfField />
                          <input type="hidden" name="queue_id" value={row.id} />
                          <input name="note" aria-label={`Note for ${row.cn_norm}`} placeholder="Note" />
                          <button className="button-secondary" type="submit" name="status" value="scan_error">
                            Scan error
                          </button>
                          <button className="button-secondary" type="submit" name="status" value="ignored">
                            Ignore
                          </button>
                        </form>
                      </div>
                    </td>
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
