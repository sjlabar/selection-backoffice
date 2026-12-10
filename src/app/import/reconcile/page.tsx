import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPktDateTime, formatPkr, isExampleText } from "@/lib/format";
import { modeLabel } from "@/lib/import-format";
import { listRoles } from "@/lib/catalog";
import { loadCutover, viewerMaySeeCutover } from "@/lib/cutover-load";
import {
  formatReconcileNumber,
  parseViewerRole,
  type CutoverReconcile,
  type ReconcileLine,
} from "@/lib/cutover";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Cutover reconcile" };

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function show(line: ReconcileLine, field: "source" | "software" | "difference"): string {
  const value = line[field];
  if (line.unit === "count") return formatReconcileNumber("count", value);
  const text = formatReconcileNumber("money", value);
  if (text === "—") return text;
  return formatPkr(text);
}

export default async function CutoverPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const requested = first(params.as);
  const role = parseViewerRole(requested);
  let roles: { code: string; name: string }[] = [];
  let allowed = false;
  let reconcile: CutoverReconcile | null = null;
  let error: string | null = null;

  try {
    roles = await listRoles();
    if (role) {
      allowed = await viewerMaySeeCutover(role);
      if (allowed) reconcile = await loadCutover();
    }
  } catch (err) {
    error = safeDbError(err);
  }

  const roleName = roles.find((item) => item.code === role)?.name ?? role;
  const blockingOpen = reconcile?.blocking.filter((item) => item.count > 0) ?? [];

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/import">Import runs</Link>
      </p>
      <header className="section-head">
        <div>
          <p className="eyebrow">Import</p>
          <h1>Cutover reconcile</h1>
          <p className="lede">
            Source is the counts and totals recorded on the latest finished import for each area.
            Software is a live database query. A difference with no review row is highlighted. This
            screen does not turn Shopify stock sync on, and it does not change a queue.
          </p>
        </div>
      </header>

      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <h2>Who is looking</h2>
        <p className="muted">
          Sign-in is not built. The Manager and the Owner can view this. Other roles cannot.
        </p>
        <form className="form-grid" action="/import/reconcile" method="get">
          <p>
            <label htmlFor="as">View as</label>
            <select id="as" name="as" defaultValue={role ?? ""}>
              <option value="">Choose a role</option>
              {roles.map((item) => (
                <option key={item.code} value={item.code}>
                  {item.name}
                </option>
              ))}
            </select>
          </p>
          <p className="form-actions">
            <button type="submit">Show</button>
          </p>
        </form>
      </section>

      {requested && !role ? <p className="error">That role code is not valid.</p> : null}

      {role && !allowed && !error ? (
        <p className="error">
          {roleName} cannot view the cutover reconcile. It is for the Manager and the Owner.
        </p>
      ) : null}

      {reconcile ? <ReconcileBody reconcile={reconcile} role={role ?? ""} blockingOpen={blockingOpen.length} /> : null}
    </div>
  );
}

function ReconcileBody({
  reconcile,
  role,
  blockingOpen,
}: {
  reconcile: CutoverReconcile;
  role: string;
  blockingOpen: number;
}) {
  const areas = [...new Set(reconcile.lines.map((line) => line.area))];
  return (
    <>
      {reconcile.example ? (
        <p className="banner">
          <strong>Example data.</strong> One of these runs used an EXAMPLE file. It is not the stock
          sheet or the order sheet. Remove it with <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <h2>Go-live checklist</h2>
        <p className="muted">
          {blockingOpen === 0
            ? "Nothing here blocks go-live. Shopify stock sync stays as it is."
            : `${blockingOpen} item${blockingOpen === 1 ? "" : "s"} block go-live. Nothing on this page switches them off.`}
        </p>
        <h3>Blocking</h3>
        <ul className="checklist">
          {reconcile.blocking.map((item) => (
            <li key={item.id}>
              <p>
                <Link href={item.href === "/import/reconcile" ? `/import/reconcile?as=${role}` : item.href}>
                  {item.label}
                </Link>{" "}
                <span className={item.count > 0 ? "count live" : "count"}>{item.count}</span>
              </p>
              <p className="muted">{item.detail}</p>
            </li>
          ))}
        </ul>
        <h3>Can stay open</h3>
        <ul className="checklist">
          {reconcile.openQueues.map((item) => (
            <li key={item.id}>
              <p>
                <Link href={item.href}>{item.label}</Link> <span className="count live">{item.count}</span>
              </p>
              <p className="muted">{item.detail}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>Runs used</h2>
          <p className="muted">
            <Link href={`/import/reconcile/export?as=${role}`}>Export CSV</Link>
          </p>
        </div>
        {reconcile.runs.length === 0 ? (
          <p className="muted">No finished import with source totals yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Area</th>
                  <th>Run</th>
                  <th>Source</th>
                  <th>Mode</th>
                  <th>Read</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {reconcile.runs.map((run) => (
                  <tr key={run.slot}>
                    <td>{run.slotLabel}</td>
                    <td>
                      <Link href={`/import/${run.id}`}>{run.id}</Link>
                    </td>
                    <td>
                      {run.sourceName}
                      {isExampleText(run.sourceName) ? <span className="badge warn"> Example</span> : null}
                    </td>
                    <td>{modeLabel(run.mode)}</td>
                    <td>{run.rowsRead}</td>
                    <td>{formatPktDateTime(new Date(run.startedAt))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {areas.map((area) => (
        <section key={area}>
          <h2>{area}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Line</th>
                  <th>Source</th>
                  <th>Software</th>
                  <th>Difference</th>
                  <th>Review rows</th>
                </tr>
              </thead>
              <tbody>
                {reconcile.lines
                  .filter((line) => line.area === area)
                  .map((line) => (
                    <tr key={line.id} className={line.unexplained ? "unexplained" : undefined}>
                      <td>
                        {line.label}
                        {line.unexplained ? <span className="badge warn"> Unexplained</span> : null}
                        {line.note ? <p className="muted">{line.note}</p> : null}
                      </td>
                      <td>{show(line, "source")}</td>
                      <td>{show(line, "software")}</td>
                      <td>{show(line, "difference")}</td>
                      <td>
                        {line.reviews.length === 0 ? (
                          "—"
                        ) : (
                          <ul className="review-links">
                            {line.reviews.map((review) => (
                              <li key={`${review.queue}-${review.id}-${review.label}`}>
                                <Link href={review.href}>
                                  {review.queue} {review.id}
                                </Link>
                                <span className="muted"> {review.label}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </>
  );
}
