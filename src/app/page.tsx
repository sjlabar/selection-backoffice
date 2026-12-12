import Link from "next/link";
import { homeCounts, listRoles, type HomeCounts } from "@/lib/catalog";
import { safeDbError } from "@/lib/db";
import { visibleHomeGroups, type HomeTile } from "@/lib/nav";
import { getSession } from "@/lib/session";

function liveCount(tile: HomeTile, counts: HomeCounts | null): number | null {
  if (!counts || !tile.live) return null;
  switch (tile.live) {
    case "openReviews":
      return counts.open_reviews;
    case "bookedWaiting":
      return counts.booked_waiting;
    case "cnPending":
      return counts.cn_pending;
    case "openingReview":
      return counts.opening_review;
    case "negativeStock":
      return counts.negative_or_zero;
    case "adjustmentsPending":
      return counts.adjustments_pending;
    case "syncFailed":
      return counts.sync_failed;
    case "courierNotReceived":
      return counts.courier_not_received;
    case "notFoundOpen":
      return counts.not_found_open;
    case "openImportReviews":
      return counts.open_import_reviews;
    case "unmatchedSettlements":
      return counts.unmatched_settlements;
    case "deliveredNotPaid":
      return counts.delivered_not_paid;
    case "paidNotDelivered":
      return counts.paid_not_delivered;
    case "codMismatch":
      return counts.cod_mismatch;
    case "bankDifference":
      return counts.bank_difference;
    case "remittedBankOpen":
      return counts.remitted_bank_open;
    case "expensesPending":
      return counts.expenses_pending;
    case "expenseDrafts":
      return counts.expense_drafts;
    case "productionExtra":
      return counts.production_extra;
    case "expenseDuplicates":
      return counts.expense_duplicates;
    case "partiesOverdue":
      return counts.parties_overdue;
    case "partiesImportReview":
      return counts.parties_import_review;
    case "partiesTotalMismatch":
      return counts.parties_total_mismatch;
    case "lotsLate":
      return counts.lots_late;
    case "costsWaiting":
      return counts.costs_waiting;
    case "wastageHigh":
      return counts.wastage_high;
    case "unknownCourierStatuses":
      return counts.unknown_courier_statuses;
    default:
      return null;
  }
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function HomePage() {
  let counts: HomeCounts | null = null;
  let roles: { code: string; name: string; is_placeholder: boolean }[] = [];
  let error: string | null = null;
  let groups = visibleHomeGroups([]);

  try {
    const session = await getSession();
    groups = visibleHomeGroups(session?.roles ?? []);
    [counts, roles] = await Promise.all([homeCounts(), listRoles()]);
  } catch (err) {
    error = safeDbError(err);
  }

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Home</p>
        <h1>Queues</h1>
        <p className="lede">
          {counts
            ? `${counts.orders} orders, ${counts.products} products, and ${counts.skus} SKUs. ${counts.booked_waiting} booked ${counts.booked_waiting === 1 ? "parcel is" : "parcels are"} waiting for pickup. ${counts.cn_pending} prepaid ${counts.cn_pending === 1 ? "parcel still has" : "parcels still have"} no CN. ${counts.courier_not_received} returned by the courier and not received. ${counts.not_found_open} not-found ${counts.not_found_open === 1 ? "scan is" : "scans are"} open.`
            : "The queue counts that need later tables stay blank."}
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      <div className="grid">
        {groups.map((group) => (
          <section key={group.title} className="panel">
            <h2>{group.title}</h2>
            <ul className="tile-list">
              {group.tiles.map((tile) => {
                const live = liveCount(tile, counts);
                return (
                  <li key={tile.label}>
                    <Link href={tile.href}>{tile.label}</Link>
                    {live === null ? (
                      <span className="count" aria-label="Not built yet">
                        —
                      </span>
                    ) : (
                      <Link href={tile.href} className="count live">
                        {live}
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>

      <section className="panel">
        <h2>Roles</h2>
        <p className="muted">
          A person can hold more than one of these roles. They see the queues for every role they hold.
          Cost and profit stay with the Owner, including the monthly profit and loss report.
        </p>
        {roles.length > 0 ? (
          <ul className="roles">
            {roles.map((role) => (
              <li key={role.code}>{role.name}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">Role names appear here once the database is migrated.</p>
        )}
      </section>
    </div>
  );
}
