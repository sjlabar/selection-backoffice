import Link from "next/link";
import { notFound } from "next/navigation";
import {
  closeOrCancelLot,
  createLotCharge,
  issueLotFabric,
  saveLotStage,
  updateLot,
} from "@/app/production/actions";
import { DecideForm } from "@/app/production/decide-form";
import { safeDbError } from "@/lib/db";
import { formatPktDate, formatPkr, isExampleText } from "@/lib/format";
import { expenseStatusLabel } from "@/lib/expense-format";
import { isOrderId } from "@/lib/order-format";
import {
  LOT_COST_TYPES,
  LOT_STAGES,
  LOT_UNITS,
  costTypeLabel,
  stageLabel,
  unitLabel,
} from "@/lib/production-format";
import {
  getLot,
  listFabricOptions,
  listStageLocations,
  listSuppliers,
  type FabricOption,
  type LocationOption,
  type LotDetail,
  type PartyOption,
} from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function LotPage({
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
  let suppliers: PartyOption[] = [];
  let locations: LocationOption[] = [];
  let fabric: FabricOption[] = [];
  let loadError: string | null = null;
  try {
    [lot, suppliers, locations, fabric] = await Promise.all([
      getLot(id),
      listSuppliers(),
      listStageLocations(),
      listFabricOptions(),
    ]);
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

  const open = lot.status === "open";

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/production">Production</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">Production lot</p>
          <h1>{lot.lot_no}</h1>
          <p className="lede">
            {lot.design_name}
            {lot.fabric_type ? ` · ${lot.fabric_type}` : ""} · {lot.status}
            {lot.expected_pcs ? ` · expected ${lot.expected_pcs} pcs` : ""}
          </p>
        </div>
        <p className="muted">
          <Link href={`/production/${lot.id}/packing`}>Packing batches</Link>
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {isExampleText(lot.notes) || lot.lot_no.startsWith("L-EX-") ? (
        <p className="banner">
          <strong>Example data.</strong> This lot is synthetic. Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <p>
          Wastage {lot.wastage_pcs ?? "—"} pcs
          {lot.wastage_pct ? ` (${lot.wastage_pct}%)` : ""}. High wastage is above the setting on{" "}
          <code>lot_wastage_high_pct</code>.
        </p>
        <p className="muted">
          Lot cost totals stay off this screen. Typed SKU cost on the packing screen is shown only to the Owner.
          The difference is a check, not a block.
        </p>
        {lot.notes ? <p>{lot.notes}</p> : null}
      </section>

      {open ? (
        <section className="panel">
          <h2>Lot</h2>
          <form className="form-grid" action={updateLot}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <p>
              <label htmlFor="design_name">Design</label>
              <input id="design_name" name="design_name" defaultValue={lot.design_name} required />
            </p>
            <p>
              <label htmlFor="fabric_type">Fabric</label>
              <input id="fabric_type" name="fabric_type" defaultValue={lot.fabric_type ?? ""} />
            </p>
            <p>
              <label htmlFor="expected_pcs">Expected pieces</label>
              <input
                id="expected_pcs"
                name="expected_pcs"
                inputMode="numeric"
                defaultValue={lot.expected_pcs ?? ""}
              />
            </p>
            <p>
              <label htmlFor="notes">Notes</label>
              <input id="notes" name="notes" defaultValue={lot.notes ?? ""} />
            </p>
            <p className="form-actions">
              <button type="submit">Save</button>
            </p>
          </form>
          <form className="inline-form" action={closeOrCancelLot}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <input name="reason" placeholder="Reason, required to cancel" />
            <button type="submit" name="status" value="closed">
              Close lot
            </button>
            <button type="submit" name="status" value="cancelled">
              Cancel lot
            </button>
          </form>
        </section>
      ) : null}

      <section>
        <h2>Stage history</h2>
        <p className="muted">
          Fabric → Printing → Embroidery → Cutting → Dhobi → Suiting → Packing. The order is not
          enforced. Nothing here posts stock.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Stage</th>
                <th>Batch</th>
                <th>Sent</th>
                <th>Received</th>
                <th>Vendor / place</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {lot.stages.length === 0 ? (
                <tr>
                  <td colSpan={6}>No stages yet.</td>
                </tr>
              ) : (
                lot.stages.map((stage) => (
                  <tr key={stage.id}>
                    <td>{stageLabel(stage.stage)}</td>
                    <td>{stage.batch_no}</td>
                    <td>
                      {stage.qty_sent ?? "—"} {unitLabel(stage.unit_in)}
                      {stage.sent_date ? ` · ${formatPktDate(stage.sent_date)}` : ""}
                    </td>
                    <td>
                      {stage.qty_received ?? "—"} {unitLabel(stage.unit_out)}
                      {stage.received_date ? ` · ${formatPktDate(stage.received_date)}` : ""}
                    </td>
                    <td>{stage.vendor_name ?? stage.location_name ?? "—"}</td>
                    <td>{stage.status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {open ? (
        <section className="panel">
          <h2>Record a stage</h2>
          <form className="form-grid" action={saveLotStage}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <p>
              <label htmlFor="stage">Stage</label>
              <select id="stage" name="stage" defaultValue="printing">
                {LOT_STAGES.map((stage) => (
                  <option key={stage} value={stage}>
                    {stageLabel(stage)}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="batch_no">Batch</label>
              <input id="batch_no" name="batch_no" defaultValue="1" inputMode="numeric" />
            </p>
            <p>
              <label htmlFor="vendor_id">Vendor</label>
              <select id="vendor_id" name="vendor_id" defaultValue="">
                <option value="">In house</option>
                {suppliers.map((party) => (
                  <option key={party.id} value={party.id}>
                    {party.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="location_id">Place</label>
              <select id="location_id" name="location_id" defaultValue="">
                <option value="">Not at a location</option>
                {locations.map((location) => (
                  <option key={location.id} value={location.id}>
                    {location.code} {location.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="unit_in">Sent unit</label>
              <select id="unit_in" name="unit_in" defaultValue="meters">
                {LOT_UNITS.map((unit) => (
                  <option key={unit} value={unit}>
                    {unitLabel(unit)}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="qty_sent">Qty sent</label>
              <input id="qty_sent" name="qty_sent" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="sent_date">Sent date</label>
              <input id="sent_date" name="sent_date" type="date" />
            </p>
            <p>
              <label htmlFor="unit_out">Received unit</label>
              <select id="unit_out" name="unit_out" defaultValue="meters">
                {LOT_UNITS.map((unit) => (
                  <option key={`out-${unit}`} value={unit}>
                    {unitLabel(unit)}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="qty_received">Qty received</label>
              <input id="qty_received" name="qty_received" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="received_date">Received date</label>
              <input id="received_date" name="received_date" type="date" />
            </p>
            <p>
              <label htmlFor="stage_notes">Notes</label>
              <input id="stage_notes" name="notes" />
            </p>
            <p>
              <label>
                <input type="checkbox" name="mark_done" value="1" /> Mark this stage done
              </label>
            </p>
            <p className="form-actions">
              <button type="submit">Save stage</button>
            </p>
          </form>
          <p className="muted">
            Printing and embroidery are meters. Cutting reads meters in and pieces out. Places are the
            existing non-sellable locations: AK Printing, Abdul Waleed Printing, ATT Printing,
            embroidery, cutting, and dhobi.
          </p>
        </section>
      ) : null}

      <section>
        <h2>Fabric on this lot</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Purchase</th>
                <th>Fabric</th>
                <th>Meters</th>
                <th>Issued</th>
              </tr>
            </thead>
            <tbody>
              {lot.issues.length === 0 ? (
                <tr>
                  <td colSpan={4}>No fabric issued.</td>
                </tr>
              ) : (
                lot.issues.map((issue) => (
                  <tr key={issue.id}>
                    <td>{issue.purchase_no}</td>
                    <td>{issue.fabric_type}</td>
                    <td>{issue.meters_issued}</td>
                    <td>{issue.issued_date ? formatPktDate(issue.issued_date) : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {open && fabric.length > 0 ? (
          <form className="form-grid" action={issueLotFabric}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <p>
              <label htmlFor="fabric_purchase_id">Approved purchase</label>
              <select id="fabric_purchase_id" name="fabric_purchase_id" required defaultValue="">
                <option value="">Pick a purchase</option>
                {fabric.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.purchase_no} {row.fabric_type} · {row.meters_left} m left
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="meters">Meters</label>
              <input id="meters" name="meters" inputMode="decimal" required />
            </p>
            <p>
              <label htmlFor="issued_date">Issued date</label>
              <input id="issued_date" name="issued_date" type="date" required />
            </p>
            <p className="form-actions">
              <button type="submit">Issue fabric</button>
            </p>
          </form>
        ) : null}
      </section>

      <section>
        <h2>Charges</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Vendor</th>
                <th>Amount</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lot.charges.length === 0 ? (
                <tr>
                  <td colSpan={6}>No charges. Fabric cost stays on the purchase.</td>
                </tr>
              ) : (
                lot.charges.map((charge) => (
                  <tr key={charge.id}>
                    <td>{formatPktDate(charge.charge_date)}</td>
                    <td>{costTypeLabel(charge.cost_type)}</td>
                    <td>{charge.vendor_name}</td>
                    <td>{formatPkr(charge.amount)}</td>
                    <td>{expenseStatusLabel(charge.status)}</td>
                    <td>
                      <DecideForm
                        kind="lot_charge"
                        id={charge.id}
                        status={charge.status}
                        back={`/production/${lot.id}`}
                      />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {open ? (
          <form className="form-grid" action={createLotCharge}>
            <CsrfField />
            <input type="hidden" name="lot_id" value={lot.id} />
            <p>
              <label htmlFor="cost_type">Type</label>
              <select id="cost_type" name="cost_type" defaultValue="printing">
                {LOT_COST_TYPES.map((costType) => (
                  <option key={costType} value={costType}>
                    {costTypeLabel(costType)}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="charge_vendor_id">Vendor</label>
              <select id="charge_vendor_id" name="vendor_id" required defaultValue="">
                <option value="">Pick a vendor</option>
                {suppliers.map((party) => (
                  <option key={party.id} value={party.id}>
                    {party.name}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="lot_stage_id">Stage</label>
              <select id="lot_stage_id" name="lot_stage_id" defaultValue="">
                <option value="">Not tied to one stage</option>
                {lot.stages.map((stage) => (
                  <option key={stage.id} value={stage.id}>
                    {stageLabel(stage.stage)} batch {stage.batch_no}
                  </option>
                ))}
              </select>
            </p>
            <p>
              <label htmlFor="charge_date">Date</label>
              <input id="charge_date" name="charge_date" type="date" required />
            </p>
            <p>
              <label htmlFor="amount">Amount</label>
              <input id="amount" name="amount" inputMode="decimal" required />
            </p>
            <p>
              <label htmlFor="invoice_ref">Invoice</label>
              <input id="invoice_ref" name="invoice_ref" />
            </p>
            <p>
              <label htmlFor="description">Description</label>
              <input id="description" name="description" />
            </p>
            <p className="form-actions">
              <button type="submit" name="submit_now" value="0">
                Save draft
              </button>
              <button type="submit" name="submit_now" value="1">
                Submit for approval
              </button>
            </p>
          </form>
        ) : null}
      </section>

      <section>
        <h2>Supplier payments for this lot</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Supplier</th>
                <th>Account</th>
                <th>Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {lot.payments.length === 0 ? (
                <tr>
                  <td colSpan={5}>
                    None. <Link href="/production/payables">Record a payment</Link>.
                  </td>
                </tr>
              ) : (
                lot.payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{formatPktDate(payment.payment_date)}</td>
                    <td>{payment.party_name}</td>
                    <td>{payment.account_name}</td>
                    <td>{formatPkr(payment.amount)}</td>
                    <td>{expenseStatusLabel(payment.status)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Packing</h2>
        {lot.batches.length === 0 ? (
          <p>
            No batches. <Link href={`/production/${lot.id}/packing`}>Open packing</Link>.
          </p>
        ) : (
          <ul>
            {lot.batches.map((batch) => (
              <li key={batch.id}>
                <Link href={`/production/${lot.id}/packing`}>
                  Batch {batch.batch_no}
                </Link>{" "}
                {formatPktDate(batch.packed_date)} · {batch.pieces} pcs · stage {batch.stage_status} ·{" "}
                {batch.status}
                {batch.is_history_import ? " · history, no stock" : ""}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
