import Link from "next/link";
import { notFound } from "next/navigation";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { areaLabel, issueLabel, modeLabel, outcomeLabel, statusLabel } from "@/lib/import-format";
import { isOpeningStockReport, isOrderImportReport, isReturnImportReport, isSettlementImportReport, isShipmentImportReport, isSkuImportReport } from "@/lib/import-report";
import { getImportRun, type ImportRunDetail } from "@/lib/imports";
import { isOrderId } from "@/lib/order-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Import run" };

function statusClass(status: string): string {
  if (status === "finished") return "badge ok";
  if (status === "failed") return "badge warn";
  return "badge";
}

export default async function ImportRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();

  let run: ImportRunDetail | null = null;
  let error: string | null = null;

  try {
    run = await getImportRun(id);
  } catch (err) {
    error = safeDbError(err);
  }

  if (!error && !run) notFound();

  const skuReport = run && isSkuImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const orderReport = run && isOrderImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const shipmentReport = run && isShipmentImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const returnReport = run && isReturnImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const openingReport = run && isOpeningStockReport(run.dry_run_report) ? run.dry_run_report : null;
  const settlementReport = run && isSettlementImportReport(run.dry_run_report) ? run.dry_run_report : null;
  const importedLabel = run?.mode === "dry_run" ? "Would import" : "Imported";
  const reviewCount =
    skuReport?.reviewRows.length ??
    orderReport?.reviewRows.length ??
    shipmentReport?.reviewRows.length ??
    returnReport?.reviewRows.length ??
    0;
  const reviewColumns = orderReport ? 8 : shipmentReport || returnReport ? 6 : 5;

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/import">Import runs</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">Import</p>
          <h1>
            Run {run?.id}{" "}
            <span className={statusClass(run?.status ?? "")}>{statusLabel(run?.status ?? "")}</span>
          </h1>
          <p className="lede">
            {run ? `${areaLabel(run.area)} · ${modeLabel(run.mode)} · ${run.source_name}` : "Import run"}
          </p>
        </div>
      </header>

      {error ? <p className="error">{error}</p> : null}

      {run && isExampleText(run.source_name) ? (
        <p className="banner">
          <strong>Example data.</strong> This run read an EXAMPLE file. It is not the stock sheet or
          the order sheet. Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      {run?.error_summary ? <p className="error">{run.error_summary}</p> : null}

      {run ? (
        <section className="panel">
          <h2>Run</h2>
          <dl className="kv">
            <dt>Source file</dt>
            <dd>{run.source_file_id ?? "—"}</dd>
            <dt>File sha256</dt>
            <dd>
              <code>{run.source_sha256}</code>
            </dd>
            <dt>Snapshot</dt>
            <dd>{formatPktDateTime(run.snapshot_taken_at)}</dd>
            <dt>Started</dt>
            <dd>{formatPktDateTime(run.started_at)}</dd>
            <dt>Finished</dt>
            <dd>{run.finished_at ? formatPktDateTime(run.finished_at) : "—"}</dd>
          </dl>
        </section>
      ) : null}

      {run && skuReport ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Rows read</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>Error</dt>
            <dd>{run.rows_error}</dd>
            <dt>Sheet cost</dt>
            <dd>{formatPkr(skuReport.totals.cost_pkr_source)}</dd>
            <dt>Cost this run writes</dt>
            <dd>{formatPkr(skuReport.totals.cost_pkr_would_import)}</dd>
            <dt>Sheet quantity</dt>
            <dd>
              {skuReport.totals.quantity_pieces_source} pieces
              {skuReport.totals.quantity_rows_blank > 0
                ? ` · ${skuReport.totals.quantity_rows_blank} blank`
                : ""}
              {skuReport.totals.quantity_rows_negative > 0
                ? ` · ${skuReport.totals.quantity_rows_negative} negative`
                : ""}
              {skuReport.totals.quantity_rows_not_numeric > 0
                ? ` · ${skuReport.totals.quantity_rows_not_numeric} not a number`
                : ""}
            </dd>
          </dl>
          <p className="muted">{skuReport.quantityNote}</p>
          <ul className="roles">
            <li>Blank or missing {skuReport.checks.blank_or_missing}</li>
            <li>Bad format {skuReport.checks.bad_format}</li>
            <li>Mixed colour {skuReport.checks.mixed_colour_numbering}</li>
            <li>Cost missing {skuReport.checks.cost_missing}</li>
            <li>Cost invalid {skuReport.checks.cost_invalid}</li>
            <li>Duplicate in file {skuReport.checks.duplicate_sku_in_file}</li>
            <li>Changed {skuReport.checks.changed_since_last_import}</li>
            <li>Already in the database {skuReport.checks.sku_already_exists}</li>
          </ul>
        </section>
      ) : null}

      {run && orderReport ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Rows read</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>Error</dt>
            <dd>{run.rows_error}</dd>
            <dt>Sheet sale</dt>
            <dd>{formatPkr(orderReport.totals.sale_pkr_source)}</dd>
            <dt>Sale this run writes</dt>
            <dd>{formatPkr(orderReport.totals.sale_pkr_would_import)}</dd>
            <dt>Sheet COD</dt>
            <dd>{formatPkr(orderReport.totals.cod_pkr_source)}</dd>
            <dt>COD this run writes</dt>
            <dd>{formatPkr(orderReport.totals.cod_pkr_would_import)}</dd>
            <dt>Pieces</dt>
            <dd>
              {orderReport.totals.pieces_source} on the sheet · {orderReport.totals.pieces_would_import}{" "}
              this run writes
            </dd>
            <dt>Old business</dt>
            <dd>{orderReport.checks.old_business}</dd>
          </dl>
          <p className="muted">{orderReport.courierNote}</p>
          <ul className="roles">
            <li>Phone not a mobile {orderReport.checks.phone_not_normalisable}</li>
            <li>Order number missing {orderReport.checks.order_no_missing}</li>
            <li>Duplicate in the file {orderReport.checks.duplicate_order_in_file}</li>
            <li>Same parcel {orderReport.checks.duplicate_order_row}</li>
            <li>Already stored {orderReport.checks.order_already_exists}</li>
            <li>Status not mapped {orderReport.checks.status_unmapped}</li>
            <li>Booked or Pending {orderReport.checks.status_booked_or_pending}</li>
            <li>SKU not in the master {orderReport.checks.sku_not_in_master}</li>
            <li>Blank or SKU missing {orderReport.checks.sku_blank_or_missing}</li>
            <li>Bad SKU text {orderReport.checks.sku_bad_format}</li>
            <li>Sheet COD differs {orderReport.checks.cod_sheet_differs}</li>
            <li>Changed {orderReport.checks.changed_since_last_import}</li>
          </ul>
        </section>
      ) : null}

      {run && shipmentReport ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Rows read</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>No parcel</dt>
            <dd>{shipmentReport.outcomes.no_parcel}</dd>
            <dt>Sheet COD</dt>
            <dd>{formatPkr(shipmentReport.totals.cod_pkr_source)}</dd>
            <dt>COD on parcels</dt>
            <dd>{formatPkr(shipmentReport.totals.cod_pkr_would_import)}</dd>
          </dl>
          <p className="muted">{shipmentReport.stockNote}</p>
          <ul className="roles">
            <li>Duplicate CN {shipmentReport.checks.duplicate_cn}</li>
            <li>Courier not in the list {shipmentReport.checks.unknown_courier}</li>
            <li>CN without a courier {shipmentReport.checks.cn_without_courier}</li>
            <li>Dispatched without a CN {shipmentReport.checks.missing_cn}</li>
            <li>CN pattern warning {shipmentReport.checks.cn_pattern_warning}</li>
            <li>Order not imported {shipmentReport.checks.order_not_imported}</li>
            <li>Changed {shipmentReport.checks.changed_since_last_import}</li>
          </ul>
        </section>
      ) : null}

      {run && returnReport ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Rows read</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>Receipts</dt>
            <dd>{returnReport.totals.receipts_would_import}</dd>
            <dt>Not-found queue</dt>
            <dd>{returnReport.totals.queue_would_open}</dd>
            <dt>Orders marked Returned</dt>
            <dd>{returnReport.totals.orders_would_mark_returned}</dd>
          </dl>
          <p className="muted">{returnReport.stockNote}</p>
          <ul className="roles">
            <li>CN not found {returnReport.checks.return_not_found}</li>
            <li>Incomplete CN {returnReport.checks.incomplete_scan}</li>
            <li>Already received {returnReport.checks.duplicate_scan}</li>
            <li>Condition not on the sheet {returnReport.checks.return_condition_missing}</li>
            <li>Received while Delivered {returnReport.checks.delivered_conflict}</li>
            <li>Changed {returnReport.checks.changed_since_last_import}</li>
          </ul>
        </section>
      ) : null}

      {run && openingReport ? (
        <section className="panel">
          <h2>{run.mode === "dry_run" ? "Dry-run report" : "Apply report"}</h2>
          <dl className="kv">
            <dt>Lines considered</dt>
            <dd>{run.rows_read}</dd>
            <dt>{importedLabel}</dt>
            <dd>{run.rows_imported}</dd>
            <dt>Unchanged</dt>
            <dd>{run.rows_unchanged}</dd>
            <dt>Changed</dt>
            <dd>{run.rows_changed}</dd>
            <dt>Review</dt>
            <dd>{run.rows_to_review}</dd>
            <dt>Opening pieces</dt>
            <dd>{openingReport.totals.pieces_opening}</dd>
            <dt>Adjustment difference</dt>
            <dd>{openingReport.totals.pieces_adjustment_difference}</dd>
            <dt>Not counted</dt>
            <dd>{openingReport.totals.not_counted}</dd>
          </dl>
          <p className="muted">{openingReport.stockNote}</p>
          <ul className="roles">
            <li>Opening {openingReport.checks.opening}</li>
            <li>Adjustment {openingReport.checks.adjustment}</li>
            <li>Matches on hand {openingReport.checks.matched}</li>
            <li>Negative {openingReport.checks.negative_qty}</li>
            <li>Blank {openingReport.checks.blank_qty}</li>
            <li>Zero {openingReport.checks.zero_qty}</li>
            <li>Not a number {openingReport.checks.non_numeric_qty}</li>
            <li>Mixed cell {openingReport.checks.mixed_cell}</li>
            <li>SKU not matched {openingReport.checks.sku_not_matched}</li>
            <li>Duplicate {openingReport.checks.duplicate_line}</li>
            <li>No count {openingReport.checks.not_counted}</li>
            <li>Unknown location {openingReport.checks.unknown_location}</li>
          </ul>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sheet row</th>
                  <th>Outcome</th>
                  <th>SKU</th>
                  <th>Location</th>
                  <th>Qty</th>
                  <th>On hand</th>
                  <th>Difference</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {openingReport.lines.length === 0 ? (
                  <tr>
                    <td colSpan={8}>No lines on this run.</td>
                  </tr>
                ) : (
                  openingReport.lines.map((row) => (
                    <tr key={`${row.sheetRow}:${row.sourceKey}`}>
                      <td>{row.sheetRow === 0 ? "—" : row.sheetRow}</td>
                      <td>{outcomeLabel(row.outcome, run.mode)}</td>
                      <td>
                        <code>{row.sku || "—"}</code>
                      </td>
                      <td>{row.location || "—"}</td>
                      <td>{row.quantity === "" ? "blank" : row.quantity}</td>
                      <td>{row.onHand === null ? "—" : row.onHand}</td>
                      <td>{row.difference === null ? "—" : row.difference}</td>
                      <td>{row.detail ?? row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {run && settlementReport ? (
        <section className="panel">
          <h2>Courier statement</h2>
          <dl className="kv">
            <dt>Courier</dt>
            <dd>{settlementReport.courier}</dd>
            <dt>Account</dt>
            <dd>{settlementReport.accountNo}</dd>
            <dt>Statement</dt>
            <dd>{settlementReport.statementRef}</dd>
            <dt>COD on the file</dt>
            <dd>{formatPkr(settlementReport.totals.cod_pkr_source)}</dd>
            <dt>COD this run would write</dt>
            <dd>{formatPkr(settlementReport.totals.cod_pkr_would_import)}</dd>
            <dt>Net this run would write</dt>
            <dd>{formatPkr(settlementReport.totals.net_pkr_would_import)}</dd>
            <dt>Lines this run would write</dt>
            <dd>{settlementReport.totals.lines_would_import}</dd>
          </dl>
          <p className="muted">{settlementReport.portalNote}</p>
          <ul>
            <li>Unmatched {settlementReport.checks.unmatched}</li>
            <li>COD mismatch {settlementReport.checks.cod_mismatch}</li>
            <li>Duplicate COD {settlementReport.checks.duplicate_cod_paid}</li>
            <li>Duplicate line {settlementReport.checks.duplicate_line_in_file}</li>
            <li>Amount invalid {settlementReport.checks.amount_invalid}</li>
            <li>CN missing {settlementReport.checks.cn_missing}</li>
          </ul>
          {settlementReport.reviewRows.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Sheet row</th>
                    <th>CN</th>
                    <th>Outcome</th>
                    <th>Issue</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {settlementReport.reviewRows.map((row) => (
                    <tr key={row.sourceKey}>
                      <td>{row.sheetRow}</td>
                      <td>{row.cn || "—"}</td>
                      <td>{outcomeLabel(row.outcome, run.mode)}</td>
                      <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                      <td>{row.detail ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

      {openingReport || settlementReport ? null : (
      <section id="reviews">
        <div className="section-head">
          <h2>Review rows</h2>
          <p className="muted">{reviewCount > 0 || skuReport || orderReport || shipmentReport || returnReport ? `${reviewCount} listed` : "No report"}</p>
        </div>
        <p className="muted">
          A flagged row is imported and listed here. A review row is not imported as it is. Blank
          and unmatched SKU text also goes to the SKU review queue when the run is apply. A shipment
          review keeps the sheet courier, CN, and tracking wording. A returns review keeps the scan.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sheet row</th>
                <th>Outcome</th>
                <th>Issue</th>
                {orderReport || shipmentReport || returnReport ? <th>Order</th> : null}
                {orderReport ? <th>Phone</th> : null}
                {orderReport ? <th>SKU</th> : skuReport ? <th>SKU text</th> : null}
                {orderReport || shipmentReport || returnReport ? <th>Courier / CN</th> : null}
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {skuReport ? (
                skuReport.reviewRows.length === 0 ? (
                  <tr>
                    <td colSpan={reviewColumns}>No review rows on this run.</td>
                  </tr>
                ) : (
                  skuReport.reviewRows.map((row) => (
                    <tr key={`${row.sheetRow}:${row.sourceKey}:${row.issueCodes.join(",")}`}>
                      <td>{row.sheetRow}</td>
                      <td>{outcomeLabel(row.outcome, run?.mode ?? "dry_run")}</td>
                      <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                      <td>
                        <code>{row.sku || "—"}</code>
                      </td>
                      <td>{row.detail ?? "—"}</td>
                    </tr>
                  ))
                )
              ) : orderReport && orderReport.reviewRows.length > 0 ? (
                orderReport.reviewRows.map((row) => (
                  <tr key={`${row.sheetRow}:${row.sourceKey}:${row.issueCodes.join(",")}`}>
                    <td>{row.sheetRow}</td>
                    <td>{outcomeLabel(row.outcome, run?.mode ?? "dry_run")}</td>
                    <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                    <td>{row.orderNo ?? "—"}</td>
                    <td>{row.phone || "—"}</td>
                    <td>
                      <code>{row.sku || "—"}</code>
                    </td>
                    <td>
                      {row.courier || row.cn ? `${row.courier || "—"} ${row.cn || ""}`.trim() : "—"}
                    </td>
                    <td>{row.detail ?? "—"}</td>
                  </tr>
                ))
              ) : shipmentReport && shipmentReport.reviewRows.length > 0 ? (
                shipmentReport.reviewRows.map((row) => (
                  <tr key={`${row.sheetRow}:${row.sourceKey}:${row.issueCodes.join(",")}`}>
                    <td>{row.sheetRow}</td>
                    <td>{outcomeLabel(row.outcome, run?.mode ?? "dry_run")}</td>
                    <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                    <td>{row.orderNo ?? "—"}</td>
                    <td>
                      {row.courier || row.cn ? `${row.courier || "—"} ${row.cn || ""}`.trim() : "—"}
                      {row.courierStatusRaw ? ` · ${row.courierStatusRaw}` : ""}
                    </td>
                    <td>{row.detail ?? "—"}</td>
                  </tr>
                ))
              ) : returnReport && returnReport.reviewRows.length > 0 ? (
                returnReport.reviewRows.map((row) => (
                  <tr key={`${row.sheetRow}:${row.sourceKey}:${row.issueCodes.join(",")}`}>
                    <td>{row.sheetRow}</td>
                    <td>{outcomeLabel(row.outcome, run?.mode ?? "dry_run")}</td>
                    <td>{row.issueCodes.map((code) => issueLabel(code)).join(", ")}</td>
                    <td>{row.orderNo ?? "—"}</td>
                    <td>
                      {row.courier || row.cn ? `${row.courier || "—"} ${row.cn || ""}`.trim() : "—"}
                      {row.batchNo ? ` · ${row.batchNo}` : ""}
                    </td>
                    <td>{row.detail ?? "—"}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={reviewColumns}>No review rows on this run.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}
    </div>
  );
}
