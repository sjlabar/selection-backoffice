import Link from "next/link";
import { notFound } from "next/navigation";
import {
  addPackedLine,
  approveTypedCost,
  createPackingBatch,
  deletePackedLine,
  markBatchStocked,
  markPackingDone,
  saveTypedCost,
  voidPackedBatch,
} from "@/app/production/actions";
import { safeDbError } from "@/lib/db";
import { formatPktDate, isExampleText } from "@/lib/format";
import { expenseStatusLabel } from "@/lib/expense-format";
import { isOrderId } from "@/lib/order-format";
import { hasPermission } from "@/lib/permissions";
import { getLot, listActiveSkus, listPackingBatches, type LotDetail, type PackingBatch, type SkuOption } from "@/lib/production";
import { getSession } from "@/lib/session";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Packing batch" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function PackingPage({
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

  let lot: LotDetail | null = null;
  let batches: PackingBatch[] = [];
  let skus: SkuOption[] = [];
  let loadError: string | null = null;
  const session = await getSession().catch(() => null);
  const includeCost = session ? hasPermission(session.roles, "view_cost_and_profit") : false;
  const canTypeCost = session ? hasPermission(session.roles, "edit_production") : false;
  const canApproveCost = session ? hasPermission(session.roles, "approve") : false;

  try {
    const found = await getLot(id);
    lot = found;
    if (found) {
      [batches, skus] = await Promise.all([listPackingBatches(id, includeCost), listActiveSkus()]);
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && !lot) notFound();
  if (!lot) {
    return (
      <div className="stack">
        <p className="error">{loadError}</p>
      </div>
    );
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href={`/production/${lot.id}`}>{lot.lot_no}</Link>
      </p>
      <header>
        <p className="eyebrow">Packing</p>
        <h1>
          {lot.lot_no} batches
        </h1>
        <p className="lede">
          Stock goes into the warehouse only when the packing stage is done and the batch is marked
          stocked. A history batch posts no movement. The Owner or a Manager approves typed cost after
          stock-in. The amount is shown only to the Owner.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {isExampleText(lot.notes) ? (
        <p className="banner">
          <strong>Example data.</strong> Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <p className="muted">
        Lot cost against typed cost times pieces is a check, not a block. Those figures are shown
        only to the Owner.
      </p>

      {lot.status === "open" ? (
        <section className="panel">
          <h2>New batch</h2>
          <form className="form-grid" action={createPackingBatch}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <p>
              <label htmlFor="batch_no">Batch</label>
              <input id="batch_no" name="batch_no" defaultValue={String(batches.length + 1)} inputMode="numeric" />
            </p>
            <p>
              <label htmlFor="packed_date">Packed date</label>
              <input id="packed_date" name="packed_date" type="date" required />
            </p>
            <p>
              <label htmlFor="notes">Notes</label>
              <input id="notes" name="notes" />
            </p>
            <p>
              <label>
                <input type="checkbox" name="is_history_import" value="1" /> History import (no stock
                movement)
              </label>
            </p>
            <p className="form-actions">
              <button type="submit">Save batch</button>
            </p>
          </form>
        </section>
      ) : null}

      {batches.map((batch) => (
        <section key={batch.id} className="panel">
          <h2>
            Batch {batch.batch_no} · {formatPktDate(batch.packed_date)} · {batch.status}
            {batch.is_history_import ? " · history" : ""}
          </h2>
          <p>
            Packing stage {batch.stage_status}. {batch.pieces} pcs.
            {batch.notes ? ` ${batch.notes}` : ""}
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Qty packed</th>
                  <th>Cost status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {batch.lines.length === 0 ? (
                  <tr>
                    <td colSpan={4}>No lines yet.</td>
                  </tr>
                ) : (
                  batch.lines.map((line) => (
                    <tr key={line.id}>
                      <td>{line.sku_code}</td>
                      <td>{line.qty_packed}</td>
                      <td>
                        {expenseStatusLabel(line.cost_status)}
                        {includeCost && line.unit_cost ? ` · ${line.unit_cost}` : ""}
                      </td>
                      <td>
                        {batch.status === "draft" ? (
                          <form action={deletePackedLine} className="inline-form">
                            <CsrfField />
                            <input type="hidden" name="lot_id" value={lot.id} />
                            <input type="hidden" name="line_id" value={line.id} />
                            <button type="submit">Remove</button>
                          </form>
                        ) : null}
                        {canTypeCost && line.cost_status !== "approved" && batch.status !== "voided" ? (
                          <form action={saveTypedCost} className="inline-form">
                            <CsrfField />
                            <input type="hidden" name="lot_id" value={lot.id} />
                            <input type="hidden" name="line_id" value={line.id} />
                            <input name="unit_cost" inputMode="decimal" placeholder="Cost / pc" required />
                            <button type="submit" name="submit_now" value="0">
                              Save cost
                            </button>
                            <button type="submit" name="submit_now" value="1">
                              Submit cost
                            </button>
                          </form>
                        ) : null}
                        {canApproveCost && line.cost_status === "submitted" ? (
                          <form action={approveTypedCost} className="inline-form">
                            <CsrfField />
                            <input type="hidden" name="lot_id" value={lot.id} />
                            <input type="hidden" name="line_id" value={line.id} />
                            <button type="submit">Approve cost</button>
                          </form>
                        ) : null}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {batch.status === "draft" ? (
            <form className="inline-form" action={addPackedLine}>
              <CsrfField />
              <input type="hidden" name="lot_id" value={lot.id} />
              <input type="hidden" name="batch_id" value={batch.id} />
              <select name="sku_id" defaultValue="" required>
                <option value="">SKU</option>
                {skus.map((sku) => (
                  <option key={sku.id} value={sku.id}>
                    {sku.sku_code}
                  </option>
                ))}
              </select>
              <input name="qty_packed" inputMode="numeric" placeholder="Qty" required />
              <button type="submit">Add line</button>
            </form>
          ) : null}

          {batch.status === "draft" && batch.stage_status !== "done" ? (
            <form action={markPackingDone}>
              <CsrfField />
              <input type="hidden" name="lot_id" value={lot.id} />
              <input type="hidden" name="batch_id" value={batch.id} />
              <button type="submit">Mark packing complete</button>
            </form>
          ) : null}
          {batch.status === "draft" && batch.stage_status === "done" ? (
            <form action={markBatchStocked}>
              <CsrfField />
              <input type="hidden" name="lot_id" value={lot.id} />
              <input type="hidden" name="batch_id" value={batch.id} />
              <button type="submit">
                {batch.is_history_import ? "Mark stocked (no movement)" : "Mark stocked → stock in at warehouse"}
              </button>
            </form>
          ) : null}
          {batch.status !== "voided" ? (
            <form className="inline-form" action={voidPackedBatch}>
              <CsrfField />
              <input type="hidden" name="lot_id" value={lot.id} />
              <input type="hidden" name="batch_id" value={batch.id} />
              <input name="reason" placeholder="Void reason" required />
              <label>
                <input type="checkbox" name="negative_override" value="1" /> Allow stock below zero
              </label>
              <input name="override_reason" placeholder="Override reason" />
              <button type="submit">Void batch</button>
            </form>
          ) : null}
        </section>
      ))}
    </div>
  );
}
