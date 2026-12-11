import Link from "next/link";
import { createLot } from "@/app/production/actions";
import { safeDbError } from "@/lib/db";
import { isExampleText } from "@/lib/format";
import { hasLotFilters, parseLotFilters, stageLabel } from "@/lib/production-format";
import { listLots, type LotListRow } from "@/lib/production";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Production" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function ProductionPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = parseLotFilters(params);
  const notice = one(params.notice);
  const error = one(params.error);

  let rows: LotListRow[] = [];
  let loadError: string | null = null;
  try {
    rows = await listLots(filters);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const example = rows.some((row) => isExampleText(row.notes) || row.lot_no.startsWith("L-EX-"));

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Production</p>
          <h1>Lots</h1>
          <p className="lede">
            Fabric, printing, embroidery, cutting, dhobi, suiting, then packing. Stock enters the
            warehouse only when a packing batch is complete. Lot cost per piece stays hidden until
            sign-in. The owner is the only role that will see it.
          </p>
        </div>
        <p className="muted">
          <Link href="/production/fabric">Fabric purchase</Link>
          {" · "}
          <Link href="/production/payables">Supplier payables</Link>
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Lots marked EXAMPLE are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <form className="filters" method="get" action="/production">
          <label className="search">
            Search
            <input name="q" defaultValue={filters.q ?? ""} placeholder="Lot number or design" />
          </label>
          <p className="form-actions">
            <button type="submit">Filter</button>
            {hasLotFilters(filters) ? <Link href="/production">Clear</Link> : null}
          </p>
        </form>
        <p className="muted">
          <Link href="/production?late=1">Late at a stage</Link>
          {" · "}
          <Link href="/production?cost=1">Typed cost waiting</Link>
          {" · "}
          <Link href="/production?wastage=1">Wastage high</Link>
        </p>
      </section>

      <section>
        <h2>{rows.length} lots</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Lot</th>
                <th>Design</th>
                <th>Fabric m</th>
                <th>Current stage</th>
                <th>At</th>
                <th>Days</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={7}>No lots match.</td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link href={`/production/${row.id}`}>{row.lot_no}</Link>
                      {row.lines_awaiting_approval > 0 ? <span className="badge warn"> Cost waiting</span> : null}
                    </td>
                    <td>{row.design_name}</td>
                    <td>{row.meters}</td>
                    <td>
                      {stageLabel(row.current_stage)}
                      {row.stage_status === "done" ? " (done)" : ""}
                      {row.wastage_pct ? <span className="muted"> · wastage {row.wastage_pct}%</span> : null}
                    </td>
                    <td>{[row.at_party, row.at_location].filter(Boolean).join(" · ") || "—"}</td>
                    <td>{row.days_at_stage ?? "—"}</td>
                    <td>{row.status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <h2>New lot</h2>
        <form className="form-grid" action={createLot}>
          <CsrfField />
          <p>
            <label htmlFor="design_name">Design</label>
            <input id="design_name" name="design_name" required />
          </p>
          <p>
            <label htmlFor="fabric_type">Fabric</label>
            <input id="fabric_type" name="fabric_type" />
          </p>
          <p>
            <label htmlFor="expected_pcs">Expected pieces</label>
            <input id="expected_pcs" name="expected_pcs" inputMode="numeric" />
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit">Save lot</button>
          </p>
        </form>
        <p className="muted">This is saved under your name. The Owner or a Manager can open a lot.</p>
      </section>
    </div>
  );
}
